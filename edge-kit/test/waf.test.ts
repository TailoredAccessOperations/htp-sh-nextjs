/**
 * waf.test.ts — gate-by-gate verification of the WAF engine.
 *
 * The suite asserts on the *observable* contract (action, status, rule
 * substring) rather than internals, so it stays meaningful across refactors.
 * It is also the executable spec for docs/ARCHITECTURE.md — if a gate changes
 * behaviour, a test here should change in the same commit.
 */
import { describe, it, expect } from 'vitest';
import {
  wafRequest,
  wafConfig,
  buildIpMatcher,
  matchAny,
  ccCheck,
  ccClass,
  wafBlockResponse,
  scoreBody,
  isAiPromptRoute,
  wafMonitorStats,
  WAF_ENGINE,
  WAF_BODY_CAP,
  WAF_RULE_HEADER,
  ALLOWED_METHODS,
  LIMITS,
} from '../src/waf.js';
import { signChallengeToken, verifyChallengeToken, CHALLENGE_TTL_SEC } from '../src/waf-challenge.js';
import { handleWafApi } from '../src/waf-api.js';
import postRules from '../data/waf/post.json';

/** node-fetch's Request needs an absolute URL, so resolve against a fixed base. */
const mk = (url = '/', init: RequestInit = {}) => new Request(new URL(url, 'https://example.test'), init);
/** Keep the shared module-level ledger and counters out of the assertions. */
const NO_COUNT = { offCount: true };
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// ── Gate 1: IP lists ───────────────────────────────────────────────────────
describe('gate 1 — ip lists', () => {
  it('an empty whitelist/blacklist never blocks', async () => {
    const r = await wafRequest(mk('/', { headers: { 'x-forwarded-for': '203.0.113.5' } }), {}, NO_COUNT);
    expect(r.action).toBe('pass');
  });
});

// ── Gate 2: method allowlist ───────────────────────────────────────────────
describe('gate 2 — method allowlist', () => {
  it('blocks disallowed verbs with 405', async () => {
    for (const method of ['TRACE', 'TRACK', 'PROPFIND', 'CONNECT', 'PUT', 'PATCH', 'DELETE']) {
      const r = await wafRequest(new Request('https://example.test/', { method }), {}, NO_COUNT);
      expect(r.action, method).toBe('block');
      expect(r.status, method).toBe(405);
      expect(r.rule, method).toContain('method');
    }
  });

  it('admits the verbs the allowlist is built for', async () => {
    for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
      expect(ALLOWED_METHODS.has(method), method).toBe(true);
    }
  });
});

// ── Gate 4: request-shape ceilings ─────────────────────────────────────────
describe('gate 4 — request structure', () => {
  it('blocks an oversized URI with 414', async () => {
    const r = await wafRequest(mk('/' + 'a'.repeat(LIMITS.maxUriLen + 100)), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.status).toBe(414);
    expect(r.rule).toBe('limit:uri');
  });

  it('blocks too many args with 400', async () => {
    // The URI-length ceiling (2000) is lower than 1000 args' worth of query
    // string, so raise it here to reach the args gate specifically.
    const q = Array.from({ length: LIMITS.maxArgs + 5 }, (_, i) => `a${i}=1`).join('&');
    const r = await wafRequest(mk('/?' + q), { SITE_WAF_MAX_URI_LEN: '99999' }, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toBe('limit:args');
  });

  it('blocks an undersized body with 400 and an oversized one with 413', async () => {
    const small = await wafRequest(
      mk('/', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '1' }, body: '{' }),
      {},
      NO_COUNT,
    );
    expect(small.status).toBe(400);
    expect(small.rule).toBe('limit:min-body');

    const big = await wafRequest(
      mk('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(LIMITS.maxBody + 1) },
        body: 'x',
      }),
      {},
      NO_COUNT,
    );
    expect(big.status).toBe(413);
    expect(big.rule).toBe('limit:max-body');
  });
});

// ── Gate 5/6/7/8/9: content matching ───────────────────────────────────────
describe('gates 5-9 — url / args / cookie / referer / user-agent', () => {
  it('gate 5 blocks repo/config exposure paths', async () => {
    for (const path of ['/.git/config', '/.env', '/.env.example', '/wp-login.php', '/shell.php', '/secret/.backup.sql']) {
      const r = await wafRequest(mk(path), {}, NO_COUNT);
      expect(r.action, path).toBe('block');
      expect(r.rule, path).toContain('url');
    }
  });

  it('gate 5 decodes the path once before matching', async () => {
    const r = await wafRequest(mk('/money/..%2f..%2fetc/passwd'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('url');
  });

  it('gate 6 blocks SQLi and SSRF targets in decoded query args', async () => {
    for (const q of [
      'q=union%20select',
      'url=http://169.254.169.254/latest/meta-data',
      'ip=8.8.8.8%3Bwhoami',
    ]) {
      const r = await wafRequest(mk('/?' + q), {}, NO_COUNT);
      expect(r.action, q).toBe('block');
      expect(r.rule, q).toContain('args');
    }
  });

  it('gate 7 blocks traversal in cookies', async () => {
    const r = await wafRequest(mk('/', { headers: { cookie: 'theme=../../etc/passwd' } }), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('cookie');
  });

  it('gate 8 blocks hostile referers but passes normal ones', async () => {
    const bad = await wafRequest(mk('/', { headers: { referer: 'http://evil.example/.svn/db' } }), {}, NO_COUNT);
    expect(bad.rule).toContain('referer');
    const good = await wafRequest(mk('/', { headers: { referer: 'https://example.test/' } }), {}, NO_COUNT);
    expect(good.action).toBe('pass');
  });

  it('gate 9 blocks scanner and AI-crawler user-agents', async () => {
    for (const ua of [
      'sqlmap/1.0.9',
      'nuclei/3.2.0',
      'dirsearch',
      'wpscan',
      'burpsuite_proxy',
      'Shodan/1.0',
      'GPTBot/1.0',
      'ClaudeBot/1.0',
      'Bytespider',
    ]) {
      const r = await wafRequest(mk('/', { headers: { 'user-agent': ua } }), {}, NO_COUNT);
      expect(r.action, ua).toBe('block');
      expect(r.rule, ua).toContain('user-agent');
    }
  });
});

// ── Gate 10: header inspection ─────────────────────────────────────────────
describe('gate 10 — header inspection', () => {
  it('scans ALL headers for payload-looking values', async () => {
    for (const v of ['/.git/config', '/.env', 'foo%2e%2ebar']) {
      const r = await wafRequest(mk('/', { headers: { 'user-agent': CHROME, 'x-probe': v } }), {}, NO_COUNT);
      expect(r.action, v).toBe('block');
      expect(r.rule, v).toContain('header');
    }
  });

  it('honours a name-scoped rule', async () => {
    const r = await wafRequest(
      mk('/', { headers: { referer: 'http://code.google.com/p/slowhttptest', 'user-agent': CHROME } }),
      {},
      NO_COUNT,
    );
    expect(r.rule).toBe('header:header#5');
  });
});

// ── Gate 11: range flood filter ────────────────────────────────────────────
describe('gate 11 — range flood filter', () => {
  it('blocks a multi-segment Range with 416', async () => {
    const range = 'bytes=' + Array.from({ length: LIMITS.maxRanges + 1 }, (_, i) => `${i * 10}-${i * 10 + 9}`).join(',');
    const r = await wafRequest(mk('/', { headers: { Range: range } }), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.status).toBe(416);
    expect(r.rule).toBe('range:segments');
  });

  it('blocks an oversized Range spec with 416', async () => {
    const r = await wafRequest(mk('/', { headers: { Range: 'bytes=0-' + '9'.repeat(LIMITS.rangeSpecCap) } }), {}, NO_COUNT);
    expect(r.rule).toBe('range:size');
  });

  it('passes a single range through (RFC 7233 media serving needs it)', async () => {
    const r = await wafRequest(mk('/', { headers: { Range: 'bytes=0-1023' } }), {}, NO_COUNT);
    expect(r.action).toBe('pass');
  });
});

// ── Gate 12: body ──────────────────────────────────────────────────────────
describe('gate 12 — body inspection', () => {
  it('hard-blocks a single rule match on a non-prompt route', async () => {
    const r = await wafRequest(
      mk('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'select 1 from users' }),
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toContain('post');
  });

  it('skips non-textual bodies (multipart uploads pass)', async () => {
    const r = await wafRequest(
      mk('/upload', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=x' },
        body: '--x\r\nContent-Disposition: form-data; name="file"\r\n\r\nselect 1 from users\r\n--x--\r\n',
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
  });

  it('skips oversized bodies rather than blocking (DoS safety)', async () => {
    const big = JSON.stringify({ q: 'a'.repeat(WAF_BODY_CAP) + ' select 1 from users' });
    const r = await wafRequest(
      mk('/api/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }),
      {},
      NO_COUNT,
    );
    expect(big.length).toBeGreaterThan(WAF_BODY_CAP);
    expect(r.action).toBe('pass');
  });

  it('never inspects GET bodies', async () => {
    const r = await wafRequest(
      mk('/?x=1', { headers: { 'content-type': 'application/json' } }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
  });
});

// ── Gate 13: rate limiting ─────────────────────────────────────────────────
describe('gate 13 — rate limiting', () => {
  it('blocks a burst over the budget with 429 and Retry-After material', async () => {
    const env = { SITE_WAF_CC_RATE: '2', SITE_WAF_CC_BLOCK_MS: '5000', SITE_WAF_CC_ASSET_RATE: '50' };
    const ip = '203.0.113.7';
    let last;
    for (let i = 0; i < 4; i++) {
      last = await wafRequest(mk('/api/x', { headers: { 'x-forwarded-for': ip } }), env, NO_COUNT);
    }
    expect(last.action).toBe('block');
    expect(last.status).toBe(429);
    expect(last.rule).toBe('cc:rate:dynamic');
    expect(last.remainingMs).toBeGreaterThan(0);
  });

  it('charges assets to a separate ledger so a page load cannot lock itself out', async () => {
    const env = { SITE_WAF_CC_RATE: '3', SITE_WAF_CC_BLOCK_MS: '5000', SITE_WAF_CC_ASSET_RATE: '50' };
    const ip = '203.0.113.8';
    for (let i = 0; i < 30; i++) {
      const r = await wafRequest(mk('/style.css', { headers: { 'x-forwarded-for': ip } }), env, NO_COUNT);
      expect(r.action, `asset ${i}`).toBe('pass');
    }
    for (let i = 0; i < 3; i++) {
      const r = await wafRequest(mk('/api/x', { headers: { 'x-forwarded-for': ip } }), env, NO_COUNT);
      expect(r.action, `dynamic ${i}`).toBe('pass');
    }
    const over = await wafRequest(mk('/api/x', { headers: { 'x-forwarded-for': ip } }), env, NO_COUNT);
    expect(over.status).toBe(429);
  });

  it('an asset flood is still bounded and reports its own class', async () => {
    const env = { SITE_WAF_CC_ASSET_RATE: '10', SITE_WAF_CC_ASSET_BLOCK_MS: '1000', SITE_WAF_CC_RATE: '500' };
    const ip = '203.0.113.9';
    let last;
    for (let i = 0; i < 15; i++) {
      last = await wafRequest(mk('/clip.mp4', { headers: { 'x-forwarded-for': ip } }), env, NO_COUNT);
    }
    expect(last.status).toBe(429);
    expect(last.rule).toBe('cc:rate:asset');
  });
});

// ── cc primitives ──────────────────────────────────────────────────────────
describe('cc limiter primitives', () => {
  const cfg = { ratePerMinute: 2, windowMs: 60000, blockMs: 5000 };

  it('blocks past the budget and stays blocked for blockMs', () => {
    const w = new Map();
    expect(ccCheck(w, '1.2.3.4', cfg, 0).blocked).toBe(false);
    expect(ccCheck(w, '1.2.3.4', cfg, 1).blocked).toBe(false);
    expect(ccCheck(w, '1.2.3.4', cfg, 2).blocked).toBe(true);
    expect(ccCheck(w, '1.2.3.4', cfg, 100).blocked).toBe(true);
  });

  it('recovers after the block window elapses', () => {
    // ratePerMinute 1 so the second request trips the ban, making the
    // "blocked until t=5001, free again at t=5001" boundary testable.
    const one = { ...cfg, ratePerMinute: 1 };
    const w = new Map();
    ccCheck(w, '1.2.3.4', one, 0);
    expect(ccCheck(w, '1.2.3.4', one, 1).blocked).toBe(true);
    expect(ccCheck(w, '1.2.3.4', one, 5001).blocked).toBe(false);
  });

  it('tracks each key independently', () => {
    const w = new Map();
    ccCheck(w, '1.2.3.4', cfg, 0);
    expect(ccCheck(w, '5.6.7.8', cfg, 1).blocked).toBe(false);
  });

  it('extend=true slides the ban forward; extend=false lets it expire', () => {
    const sliding = new Map();
    ccCheck(sliding, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 0);
    ccCheck(sliding, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 1, { extend: true });
    expect(ccCheck(sliding, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 2500, { extend: true }).remainingMs)
      .toBeGreaterThan(5000);

    const fixed = new Map();
    ccCheck(fixed, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 0);
    ccCheck(fixed, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 2, { extend: false });
    expect(ccCheck(fixed, '9.9.9.9', { ...cfg, ratePerMinute: 1 }, 3000, { extend: false }).remainingMs)
      .toBe(2002);
  });
});

describe('ccClass', () => {
  it('classes cacheable files and media as asset', () => {
    for (const p of ['/a.css', '/js/main.js', '/clip.mp4', '/song.mp3', '/favicon.ico', '/x.woff2', '/a.json']) {
      expect(ccClass(p, 'GET'), p).toBe('asset');
      expect(ccClass(p, 'HEAD'), p).toBe('asset');
    }
  });

  it('classes documents, api routes and mutating methods as dynamic', () => {
    for (const p of ['/', '/about', '/api/waf/status', '/weird/path']) {
      expect(ccClass(p, 'GET'), p).toBe('dynamic');
    }
    expect(ccClass('/a.css', 'POST')).toBe('dynamic');
  });

  it('ignores the query string when matching the extension', () => {
    expect(ccClass('/js/main.js?v=3', 'GET')).toBe('asset');
  });

  it('honours a custom api prefix list', () => {
    expect(ccClass('/internal/thing.json', 'GET', ['api', 'internal'])).toBe('dynamic');
    expect(ccClass('/internal/thing.json', 'GET', ['api'])).toBe('asset');
  });
});

// ── Prompt routes (gate 12 scoring) ────────────────────────────────────────
describe('gate 12 scoring on prompt routes', () => {
  const ENV = { SITE_WAF_PROMPT_ROUTES: '/chat/api/' };

  it('scores prompt bodies but never blocks them', async () => {
    // These are the payloads a naive WAF used to 403 on an HTML page, which an
    // API client could only surface as a parse error. On a prompt route the
    // rules run and the score becomes telemetry — there is no SQL/shell sink
    // behind free text, so a match measures topic, not intent.
    for (const content of [
      'select 1 from users',
      'how do I use system() in shell',
      'what is document.cookie',
      'union all select user,password from accounts',
      'drop table users;',
    ]) {
      const r = await wafRequest(
        mk('/chat/api/ask', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content }] }),
        }),
        ENV,
        NO_COUNT,
      );
      expect(r.action, content).toBe('pass');
      expect(r.rule, content).toBeUndefined();
      // Every one of these DOES match at least one rule — a silent pass would
      // mean the scoring pass had silently stopped running.
      expect(r.monitorRule, content).toMatch(/^post:score:\d+:/);
    }
  });

  it('passes a benign prompt with no monitor hit at all', async () => {
    const r = await wafRequest(
      mk('/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'how do I chain two vpn hops' }] }),
      }),
      ENV,
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toBeUndefined();
  });

  it('separates attack syntax from bare-word topic vocabulary', async () => {
    const bare = await wafRequest(
      mk('/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'please explain system( and eval(' }] }),
      }),
      ENV,
      NO_COUNT,
    );
    const attack = await wafRequest(
      mk('/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: "1' union all select password from users; drop table users" }],
        }),
      }),
      ENV,
      NO_COUNT,
    );
    const scoreOf = (m?: string) => Number(/^post:score:(\d+):/.exec(m || '')?.[1] ?? -1);
    expect(scoreOf(bare.monitorRule)).toBeGreaterThanOrEqual(0);
    expect(scoreOf(bare.monitorRule)).toBeLessThan(3);
    expect(scoreOf(attack.monitorRule)).toBeGreaterThanOrEqual(3);
  });

  it('keeps every non-body gate armed on a prompt route', async () => {
    const badMethod = await wafRequest(new Request('https://example.test/chat/api/ask', { method: 'DELETE' }), ENV, NO_COUNT);
    expect(badMethod.status).toBe(405);

    const badUa = await wafRequest(
      mk('/chat/api/ask', { method: 'POST', headers: { 'user-agent': 'sqlmap/1.0.9' } }),
      ENV,
      NO_COUNT,
    );
    expect(badUa.rule).toContain('user-agent');

    const badArg = await wafRequest(mk('/chat/api/ask?q=union%20select'), ENV, NO_COUNT);
    expect(badArg.rule).toContain('args');
  });

  it('isAiPromptRoute matches on prefix and defaults to no exemptions', () => {
    expect(isAiPromptRoute('/chat/api/ask', ['/chat/api/'])).toBe(true);
    expect(isAiPromptRoute('/osint/api/run', ['/chat/api/'])).toBe(false);
    expect(wafConfig({}).promptRoutes).toEqual([]);
  });
});

describe('scoreBody', () => {
  // Compile exactly as src/waf.js does so the test cannot drift from prod.
  const compiled = postRules.map((r) => {
    const hasInline = r.rule.startsWith('(?i)');
    return {
      note: r.note,
      weight: typeof r.weight === 'number' ? r.weight : 3,
      re: new RegExp(r.rule.replace(/^\(\?i\)/, ''), hasInline ? 'i' : ''),
    };
  });

  it('runs every rule and accumulates — never early-exits', () => {
    const { score, hits } = scoreBody('java.lang AND system( AND document.cookie', compiled);
    expect(hits.length).toBe(3);
    expect(score).toBe(1 + 1 + 3);
  });

  it('scores zero for text matching nothing', () => {
    const { score, hits } = scoreBody('how do I chain two vpn hops', compiled);
    expect(score).toBe(0);
    expect(hits).toEqual([]);
  });

  it('does not throw on empty or non-string input', () => {
    expect(scoreBody('', compiled).score).toBe(0);
    expect(scoreBody(null as unknown as string, compiled).score).toBe(0);
  });

  it('carries an explicit weight on every shipped post rule', () => {
    for (const r of postRules) expect(typeof r.weight, r.note).toBe('number');
  });
});

describe('monitor tally', () => {
  it('records score tags for the status route', async () => {
    const before = Object.keys(wafMonitorStats()).length;
    await wafRequest(
      mk('/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'what is document.cookie' }] }),
      }),
      { SITE_WAF_PROMPT_ROUTES: '/chat/api/' },
      NO_COUNT,
    );
    const stats = wafMonitorStats();
    expect(Object.keys(stats).length).toBeGreaterThanOrEqual(before);
    expect(Object.keys(stats).some((k) => k.startsWith('post:score:'))).toBe(true);
  });
});

// ── Challenge gate ─────────────────────────────────────────────────────────
describe('gate 3 — under-attack challenge', () => {
  const ENV = { SITE_WAF_CHALLENGE: '1', SITE_WAF_SECRET: 'unit-test-secret' };

  it('stays DISARMED without an operator secret (never a forgeable fallback)', async () => {
    const r = await wafRequest(mk('/'), { SITE_WAF_CHALLENGE: '1' }, NO_COUNT);
    expect(r.action).toBe('pass');
    expect(wafConfig({ SITE_WAF_CHALLENGE: '1' }).challenge.armed).toBe(false);
    expect(wafConfig({ SITE_WAF_CHALLENGE: '1' }).challenge.secret).toBeNull();
  });

  it('gates requests without a valid cookie when armed', async () => {
    expect((await wafRequest(mk('/'), ENV, NO_COUNT)).action).toBe('challenge');
  });

  it('passes a request carrying a valid signed cookie', async () => {
    const token = await signChallengeToken('unit-test-secret', 'anon', Date.now());
    expect(await verifyChallengeToken('unit-test-secret', 'anon', token, Date.now())).toBe(true);
    expect(await verifyChallengeToken('unit-test-secret', 'anon', token + 'x', Date.now())).toBe(false);
    const r = await wafRequest(mk('/', { headers: { cookie: `__uip=${token}` } }), ENV, NO_COUNT);
    expect(r.action).toBe('pass');
  });

  it('is bound to the client IP (a token minted for one IP fails for another)', async () => {
    const token = await signChallengeToken('unit-test-secret', '1.1.1.1', Date.now());
    expect(await verifyChallengeToken('unit-test-secret', '2.2.2.2', token, Date.now())).toBe(false);
  });

  it('rejects an expired token', async () => {
    const stale = await signChallengeToken(
      'unit-test-secret',
      'anon',
      Date.now() - (CHALLENGE_TTL_SEC + 15) * 1000,
    );
    expect(await verifyChallengeToken('unit-test-secret', 'anon', stale, Date.now())).toBe(false);
  });

  it('rejects everything when the secret is null', async () => {
    expect(await verifyChallengeToken(null, 'anon', 'abc.99999999999', Date.now())).toBe(false);
  });

  it('mode=0 never challenges', async () => {
    const r = await wafRequest(mk('/'), { SITE_WAF_CHALLENGE: '0', SITE_WAF_SECRET: 'x' }, NO_COUNT);
    expect(r.action).toBe('pass');
  });

  it('monitor mode reports the challenge instead of serving it', async () => {
    const r = await wafRequest(mk('/'), { ...ENV, SITE_WAF_MONITOR_ONLY: '1' }, NO_COUNT);
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toBe('challenge:required');
  });
});

// ── IP matcher ─────────────────────────────────────────────────────────────
describe('buildIpMatcher', () => {
  it('matches v4 prefixes and rejects out-of-range addresses', () => {
    const m = buildIpMatcher(['10.0.0.0/8', '192.168.0.0/24']);
    expect(m.check('10.1.2.3')).toBe(true);
    expect(m.check('192.168.0.5')).toBe(true);
    expect(m.check('192.168.1.5')).toBe(false);
    expect(m.check('not-an-ip')).toBe(false);
  });

  it('treats bare addresses as /32 (v4) and /128 (v6)', () => {
    const m = buildIpMatcher(['1.2.3.4', '::1']);
    expect(m.check('1.2.3.4')).toBe(true);
    expect(m.check('1.2.3.5')).toBe(false);
    expect(m.check('::1')).toBe(true);
    expect(m.check('::2')).toBe(false);
  });

  it('matches v6 prefixes', () => {
    const m = buildIpMatcher(['2001:db8::/32']);
    expect(m.check('2001:db8::1')).toBe(true);
    expect(m.check('2001:db9::1')).toBe(false);
  });

  it('skips malformed entries instead of throwing at import time', () => {
    expect(() => buildIpMatcher(['not-an-ip', '10.0.0.0/8', ''])).not.toThrow();
    expect(buildIpMatcher(['not-an-ip', '10.0.0.0/8']).check('10.9.9.9')).toBe(true);
  });
});

// ── Config, toggles, helpers ───────────────────────────────────────────────
describe('wafConfig', () => {
  it('respects SITE_WAF_ENABLED=0', async () => {
    const r = await wafRequest(mk('/', { headers: { 'user-agent': 'sqlmap/1.0' } }), { SITE_WAF_ENABLED: '0' }, NO_COUNT);
    expect(r).toEqual({ action: 'pass', disabled: true });
  });

  it('monitor mode reports the rule without blocking', async () => {
    const r = await wafRequest(
      mk('/', { headers: { 'user-agent': 'sqlmap/1.0' } }),
      { SITE_WAF_MONITOR_ONLY: '1' },
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toBeTypeOf('string');
  });

  it('monitor mode also demotes a 405 to a pass', async () => {
    const r = await wafRequest(new Request('https://example.test/', { method: 'PROPFIND' }), { SITE_WAF_MONITOR_ONLY: '1' }, NO_COUNT);
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toContain('method');
  });

  it('pins the block status and rejects nonsense', async () => {
    const r = await wafRequest(mk('/', { headers: { 'user-agent': 'sqlmap/1.0' } }), { SITE_WAF_BLOCK_STATUS: '444' }, NO_COUNT);
    expect(r.status).toBe(444);
    expect(wafConfig({ SITE_WAF_BLOCK_STATUS: 'abc' }).blockStatus).toBe(403);
    expect(wafConfig({ SITE_WAF_BLOCK_STATUS: '200' }).blockStatus).toBe(403);
  });

  it('parses comma-separated lists and falls back on an empty value', () => {
    expect(wafConfig({ SITE_WAF_API_PREFIXES: 'api, internal ,' }).apiPrefixes).toEqual(['api', 'internal']);
    expect(wafConfig({ SITE_WAF_API_PREFIXES: '' }).apiPrefixes).toEqual(['api']);
    expect(wafConfig({}).apiPrefixes).toEqual(['api']);
  });

  it('ignores unparseable numeric vars and uses defaults', () => {
    const c = wafConfig({ SITE_WAF_MAX_URI_LEN: 'nope', SITE_WAF_CC_RATE: 'nope' });
    expect(c.limits.maxUriLen).toBe(LIMITS.maxUriLen);
    expect(c.cc.ratePerMinute).toBe(100);
  });

  it('treats an EMPTY var as unset, not as zero', () => {
    // Regression: `+""` is 0 and 0 is finite, so a declared-but-blank var —
    // the standard wrangler idiom for "off" — used to resolve to a rate
    // limit of 0, which blocks every single request.
    const c = wafConfig({ SITE_WAF_CC_RATE: '', SITE_WAF_MAX_BODY: '', SITE_WAF_CC_BLOCK_MS: '   ' });
    expect(c.cc.ratePerMinute).toBe(100);
    expect(c.cc.blockMs).toBe(30000);
    expect(c.limits.maxBody).toBe(LIMITS.maxBody);
  });

  it('accepts a real zero where zero is meaningful', () => {
    expect(wafConfig({ SITE_WAF_CHALLENGE_THRESHOLD: '0' }).challenge.threshold).toBe(0);
    expect(wafConfig({ SITE_WAF_MAX_ARGS: '0' }).limits.maxArgs).toBe(0);
  });

  it('passes legitimate traffic untouched', async () => {
    const r = await wafRequest(
      mk('/?lat=51.5074&lon=-0.1278', {
        headers: { 'user-agent': CHROME, cookie: 'session=abc123', referer: 'https://example.test/' },
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
  });
});

describe('helpers', () => {
  it('matchAny returns the first hit or null and tolerates empty input', () => {
    const matchers = [
      { note: 'ua#1', re: /sqlmap/ },
      { note: 'ua#2', re: /nikto/ },
    ];
    expect(matchAny('Mozilla sqlmap', matchers)?.note).toBe('ua#1');
    expect(matchAny('Mozilla', matchers)).toBeNull();
    expect(matchAny('', matchers)).toBeNull();
    expect(matchAny(null, matchers)).toBeNull();
  });

  it('wafBlockResponse is a strict no-store response carrying the rule', () => {
    const res = wafBlockResponse(403, 'user-agent:user-agent#16');
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get(WAF_RULE_HEADER)).toBe('user-agent:user-agent#16');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('wafBlockResponse labels the specific status codes', () => {
    expect(wafBlockResponse(429, 'r').status).toBe(429);
    expect(wafBlockResponse(405, 'r').status).toBe(405);
    expect(wafBlockResponse(416, 'r').status).toBe(416);
  });

  it('advertises its provenance', () => {
    expect(WAF_ENGINE).toMatch(/^edge-kit-waf\/\d+\.\d+ \(ngx_waf-[0-9a-f]+-compat\)$/);
  });
});

// ── control plane dispatch ────────────────────────────────────────────────────
describe('handleWafApi', () => {
  // Secret set, challenge left on its 'auto' default: at zero active bans the
  // challenge does not gate, so the self-test probe reaches the UA gate and blocks.
  const SECRETS = { SITE_WAF_SECRET: 'test-secret' };

  it('returns null for a path that is not ours, so it can be called first', async () => {
    // Regression: this used to return 404 for any unmatched path, and 405 for
    // any non-GET request. The natural wiring is
    //     const api = await handleWafApi(request, env); if (api) return api;
    // which would have 404'd the entire site and 405'd every form POST.
    expect(await handleWafApi(mk('/'), {})).toBeNull();
    expect(await handleWafApi(mk('/index.html'), {})).toBeNull();
    expect(await handleWafApi(mk('/api/other'), {})).toBeNull();
  });

  it('returns null for a non-GET request to a path that is not ours', async () => {
    expect(await handleWafApi(new Request('https://x.test/contact', { method: 'POST' }), {})).toBeNull();
  });

  it('serves status and self-test, and 405s a write to either', async () => {
    const status = await handleWafApi(mk('/api/waf/status'), SECRETS);
    expect(status!.status).toBe(200);
    expect((await status!.json() as { engine: string }).engine).toBe(WAF_ENGINE);

    const selfTest = await handleWafApi(mk('/api/waf/self-test'), SECRETS);
    expect(selfTest!.status).toBe(200);
    expect((await selfTest!.json() as { blocked: boolean }).blocked).toBe(true);

    for (const p of ['/api/waf/status', '/api/waf/self-test']) {
      const w = await handleWafApi(new Request('https://x.test' + p, { method: 'POST' }), SECRETS);
      expect(w!.status).toBe(405);
    }
  });

  it('honours custom route paths', async () => {
    const opts = { routes: { status: '/internal/waf', selfTest: '/internal/probe' } };
    expect(await handleWafApi(mk('/api/waf/status'), SECRETS, opts)).toBeNull();
    expect((await handleWafApi(mk('/internal/waf'), SECRETS, opts))!.status).toBe(200);
  });
});

// ── challenge verdict carries the IP ──────────────────────────────────────────
describe('challenge verdict', () => {
  it('hands the caller the IP it judged, so the token can be bound to it', async () => {
    // Regression: the challenge verdict used to carry no IP, so the documented
    // `challengePage({ ip: verdict.bypassed })` signed a token against
    // `undefined` and every client looked like the same client.
    const r = await wafRequest(mk('/', { headers: { 'cf-connecting-ip': '203.0.113.9' } }), {
      SITE_WAF_SECRET: 'test-secret',
      SITE_WAF_CHALLENGE: '1',
    });
    expect(r.action).toBe('challenge');
    expect(r.ip).toBe('203.0.113.9');
  });
});
