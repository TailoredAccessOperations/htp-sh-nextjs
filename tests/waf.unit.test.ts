import { describe, it, expect, beforeEach } from 'vitest';
import {
  wafRequest,
  wafConfig,
  buildIpMatcher,
  matchAny,
  ccCheck,
  ccClass,
  wafBlockResponse,
  WAF_ENGINE,
  WAF_BODY_CAP,
} from '../src/waf.js';
import { signChallengeToken, verifyChallengeToken, CHALLENGE_TTL_SEC } from '../src/waf-challenge.js';
import { scoreBody, isAiPromptRoute, AI_PROMPT_ROUTES, wafMonitorStats } from '../src/waf.js';
import postRules from '../data/waf/post.json';

// node-fetch's Request does `new URL(input)` with no base, so relative urls
// (mk('/')) throw "Invalid URL" — resolve against the plan's own absolute base.
const mk = (url = 'https://htp.sh/', init: RequestInit = {}) => new Request(new URL(url, 'https://htp.sh'), init);
const NO_COUNT = { offCount: true };

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

describe('waf engine gate matching', () => {
  beforeEach(() => { /* each test builds its own request; ledger/counters shared but offCount keeps them inert */ });

  it('blocks sqlmap user-agents at gate 6', async () => {
    const r = await wafRequest(mk('/', { headers: { 'user-agent': 'sqlmap/1.0.9' } }), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.status).toBe(403);
    expect(r.rule).toContain('user-agent');
  });

  it('blocks SQLi in decoded query args at gate 3', async () => {
    const r = await wafRequest(mk('https://htp.sh/osint/?q=union%20select'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('args');
  });

  it('blocks blocked-file paths at gate 2 (url)', async () => {
    const r = await wafRequest(mk('https://htp.sh/secret/.backup.sql'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('url');
  });

  it('scores AI chat prompt bodies but never blocks on them', async () => {
    // These are the exact payloads the WAF used to 403 with an HTML page, which
    // the chat client could only surface as `Unexpected token '<'`. Gate 12 now
    // runs all 26 rules on this route and records the score as telemetry, but
    // there is no SQL/shell sink behind a prompt, so a rule match measures topic
    // rather than intent and must not block.
    for (const content of [
      'select 1 from users',
      'how do I use system() in shell',
      'what is document.cookie',
      'union all select user,password from accounts',
      'drop table users;',
    ]) {
      const r = await wafRequest(
        mk('https://htp.sh/chat/api/ask', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content }] }),
        }),
        {},
        NO_COUNT,
      );
      expect(r.action, content).toBe('pass');
      expect(r.rule, content).toBeUndefined();
      // Every one of these does match at least one rule, so the route is
      // genuinely scanned — a silent pass would mean the exemption is back.
      expect(r.monitorRule, content).toMatch(/^post:score:\d+:/);
    }
  });

  it('passes a benign chat body with no monitor hit at all', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'how do I chain two wgcf wireguard hops' }] }),
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toBeUndefined();
  });

  it('scores a genuine attack higher than a bare-word topic match', async () => {
    const bare = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'please explain system( and eval(' }] }),
      }),
      {},
      NO_COUNT,
    );
    const attack = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: "1' union all select password from users; drop table users" }] }),
      }),
      {},
      NO_COUNT,
    );
    const scoreOf = (m?: string) => Number(/^post:score:(\d+):/.exec(m || '')?.[1] ?? -1);
    expect(scoreOf(bare.monitorRule)).toBeGreaterThanOrEqual(0);
    expect(scoreOf(bare.monitorRule)).toBeLessThan(3);
    expect(scoreOf(attack.monitorRule)).toBeGreaterThanOrEqual(3);
  });

  it('still blocks SQLi in JSON bodies on non-AI endpoints', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/osint/api/run', {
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

  it('keeps the non-body gates armed on the chat API', async () => {
    const badMethod = await wafRequest(new Request('https://htp.sh/chat/api/ask', { method: 'DELETE' }), {}, NO_COUNT);
    expect(badMethod.action).toBe('block');
    expect(badMethod.status).toBe(405);

    const tooSmall = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '1' },
        body: '{',
      }),
      {},
      NO_COUNT,
    );
    expect(tooSmall.action).toBe('block');
    expect(tooSmall.rule).toBe('limit:min-body');

    const badUa = await wafRequest(
      mk('https://htp.sh/chat/api/ask', { method: 'POST', headers: { 'user-agent': 'sqlmap/1.0.9' } }),
      {},
      NO_COUNT,
    );
    expect(badUa.action).toBe('block');
    expect(badUa.rule).toContain('user-agent');
  });

  it('blocks path-traversal cookies at gate 4', async () => {
    const r = await wafRequest(mk('/', { headers: { cookie: 'theme=../../etc/passwd' } }), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('cookie');
  });

  it('blocks malicious referers at gate 5', async () => {
    const r = await wafRequest(
      mk('/', { headers: { referer: 'http://evil.example/.svn/db' } }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toContain('referer');
  });

  it('blocks disallowed methods with 405 at gate 2 (method allowlist)', async () => {
    for (const method of ['TRACE', 'TRACK', 'PROPFIND', 'CONNECT', 'PUT', 'PATCH', 'DELETE']) {
      const r = await wafRequest(new Request('https://htp.sh/', { method }), {}, NO_COUNT);
      expect(r.action, method).toBe('block');
      expect(r.status, method).toBe(405);
      expect(r.rule, method).toContain('method');
    }
  });

  it('blocks encoded traversal via decoded-path scan at gate 3 (url)', async () => {
    const r = await wafRequest(mk('https://htp.sh/money/..%2f..%2fetc/passwd'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('url');
  });

  it('blocks repo/config exposure paths at gate 3 (url)', async () => {
    for (const path of ['/.git/config', '/.env', '/.env.example', '/wp-login.php', '/shell.php']) {
      const r = await wafRequest(mk(path), {}, NO_COUNT);
      expect(r.action, path).toBe('block');
      expect(r.rule, path).toContain('url');
    }
  });

  it('blocks SSRF targets in query args at gate 4 (args)', async () => {
    const r = await wafRequest(mk('https://htp.sh/osint/?url=http://169.254.169.254/latest/meta-data'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('args');
  });

  it('blocks shell metacharacters in decoded query args at gate 4 (args)', async () => {
    const r = await wafRequest(mk('https://htp.sh/osint/?ip=8.8.8.8%3Bwhoami'), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.rule).toContain('args');
  });

  it('blocks modern scanner user-agents at gate 7', async () => {
    for (const ua of ['nuclei/3.2.0', 'Mozilla/5.0 Acunetix', 'dirsearch', 'wpscan', 'burpsuite_proxy', 'Shodan/1.0']) {
      const r = await wafRequest(mk('/', { headers: { 'user-agent': ua } }), {}, NO_COUNT);
      expect(r.action, ua).toBe('block');
      expect(r.rule, ua).toContain('user-agent');
    }
  });

  it('skips non-textual bodies (multipart uploads pass gate 7)', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/upload', {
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
    // Non-exempt path, so this still exercises the WAF_BODY_CAP skip.
    const big = JSON.stringify({ q: 'a'.repeat(50000) + ' select 1 from users' });
    const r = await wafRequest(
      mk('https://htp.sh/osint/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: big,
      }),
      {},
      NO_COUNT,
    );
    expect(big.length).toBeGreaterThan(WAF_BODY_CAP);
    expect(r.action).toBe('pass');
  });

  it('passes legitimate traffic with zero matches', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/osint/?lat=51.5074&lon=-0.1278', {
        headers: {
          'user-agent': CHROME,
          cookie: 'session=abc123',
          referer: 'https://htp.sh/osint/',
        },
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
  });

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

  it('monitor mode also lets method blocks pass while reporting', async () => {
    const r = await wafRequest(
      new Request('https://htp.sh/', { method: 'PROPFIND' }),
      { SITE_WAF_MONITOR_ONLY: '1' },
      NO_COUNT,
    );
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toContain('method');
  });

  it('pins block status from config', async () => {
    const r = await wafRequest(mk('/', { headers: { 'user-agent': 'sqlmap/1.0' } }), { SITE_WAF_BLOCK_STATUS: '444' }, NO_COUNT);
    expect(r.status).toBe(444);
    expect(wafConfig({ SITE_WAF_BLOCK_STATUS: 'abc' }).blockStatus).toBe(403);
  });
});

describe('ngx_lua-anti-ddos style request-shape limits', () => {
  it('blocks oversized URIs at gate 4 with 414', async () => {
    const r = await wafRequest(mk('https://htp.sh/' + 'a'.repeat(2100)), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.status).toBe(414);
    expect(r.rule).toBe('limit:uri');
  });

  it('blocks request bodies below the floor at gate 4 with 400', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '1' },
        body: '{',
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.status).toBe(400);
    expect(r.rule).toBe('limit:min-body');
  });

  it('blocks >100-segment Range headers at gate 11 with 416', async () => {
    const range =
      'bytes=' +
      Array.from({ length: 101 }, (_, i) => `${i * 10}-${i * 10 + 9}`).join(',');
    const r = await wafRequest(mk('/', { headers: { Range: range } }), {}, NO_COUNT);
    expect(r.action).toBe('block');
    expect(r.status).toBe(416);
    expect(r.rule).toBe('range:segments');
  });

  it('passes single-range headers through (media resolves RFC 7233)', async () => {
    const r = await wafRequest(mk('/', { headers: { Range: 'bytes=0-1023' } }), {}, NO_COUNT);
    expect(r.action).toBe('pass');
  });

  it('blocks repo/config probes in any header at gate 10 (all-header scan)', async () => {
    for (const headerValue of ['/.git/config', '/.env', 'foo%2e%2ebar']) {
      const r = await wafRequest(
        mk('/', { headers: { 'user-agent': CHROME, 'x-probe': headerValue } }),
        {},
        NO_COUNT,
      );
      expect(r.action, headerValue).toBe('block');
      expect(r.rule, headerValue).toBeTypeOf('string');
      expect(r.rule, headerValue).toContain('header');
    }
  });

  it('blocks slowhttptest referers via the name-scoped header rule at gate 10', async () => {
    const r = await wafRequest(
      mk('/', { headers: { referer: 'http://code.google.com/p/slowhttptest', 'user-agent': CHROME } }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toBe('header:header#5');
  });

  it('blocks AI-crawler user-agents at gate 9', async () => {
    for (const ua of ['GPTBot/1.0', 'ClaudeBot/1.0', 'Bytespider', 'PerplexityBot/1.0', 'CCBot/2.0', 'DeepSeek']) {
      const r = await wafRequest(mk('/', { headers: { 'user-agent': ua } }), {}, NO_COUNT);
      expect(r.action, ua).toBe('block');
      expect(r.rule, ua).toContain('user-agent');
    }
  });

  it('rewrites challenge mode/secret via env', () => {
    const c = wafConfig({ SITE_WAF_CHALLENGE: '1', SITE_WAF_MAX_URI_LEN: '99' });
    expect(c.challenge.mode).toBe('1');
    expect(c.limits.maxUriLen).toBe(99);
    expect(c.extendBans).toBe(true);
  });
});

describe('under-attack challenge gate', () => {
  const ENV = { SITE_WAF_CHALLENGE: '1', SITE_WAF_SECRET: 'unit-test-secret' };

  it('mode=1 gates requests lacking a valid cookie (action: challenge)', async () => {
    const r = await wafRequest(mk('/'), ENV, NO_COUNT);
    expect(r.action).toBe('challenge');
  });

  it('passes a request carrying a valid signed cookie under mode=1', async () => {
    const token = await signChallengeToken('unit-test-secret', 'anon', Date.now());
    expect(await verifyChallengeToken('unit-test-secret', 'anon', token, Date.now())).toBe(true);
    expect(await verifyChallengeToken('unit-test-secret', 'anon', token + 'x', Date.now())).toBe(false);
    const r = await wafRequest(mk('/', { headers: { cookie: `__uip=${token}` } }), ENV, NO_COUNT);
    expect(r.action).toBe('pass');
  });

  it('mode=0 never challenges', async () => {
    const r = await wafRequest(mk('/'), { SITE_WAF_CHALLENGE: '0' }, NO_COUNT);
    expect(r.action).toBe('pass');
  });

  it('monitor mode reports the challenge without serving it', async () => {
    const r = await wafRequest(mk('/'), { ...ENV, SITE_WAF_MONITOR_ONLY: '1' }, NO_COUNT);
    expect(r.action).toBe('pass');
    expect(r.monitorRule).toBe('challenge:required');
  });

  it('rejects a token whose expiry is in the past', async () => {
    const stale = await signChallengeToken('unit-test-secret', 'anon', Date.now() - (CHALLENGE_TTL_SEC + 15) * 1000);
    expect(await verifyChallengeToken('unit-test-secret', 'anon', stale, Date.now())).toBe(false);
  });
});

describe('ip matcher (CIDR v4 + v6)', () => {
  it('matches v4 prefixes and rejects out-of-range addresses', () => {
    const m = buildIpMatcher(['10.0.0.0/8', '192.168.0.0/24']);
    expect(m.check('10.1.2.3')).toBe(true);
    expect(m.check('192.168.0.5')).toBe(true);
    expect(m.check('192.168.1.5')).toBe(false);
    expect(m.check('172.16.0.1')).toBe(false);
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
});

describe('cc request classification (gate 13 class split)', () => {
  it('classes cacheable files and media as asset', () => {
    for (const p of ['/htp-critical.css', '/js/main.js', '/chat/chat.js', '/videos/RCE.mp4', '/music/a.mp3', '/favicon.ico', '/fonts/x.woff2']) {
      expect(ccClass(p, 'GET'), p).toBe('asset');
      expect(ccClass(p, 'HEAD'), p).toBe('asset');
    }
  });

  it('classes documents, api routes and mutating methods as dynamic', () => {
    for (const p of ['/', '/chat', '/money', '/osint', '/api/waf/status', '/chat/api/ask', '/osint/api/run', '/weird/path']) {
      expect(ccClass(p, 'GET'), p).toBe('dynamic');
    }
    expect(ccClass('/htp-critical.css', 'POST')).toBe('dynamic');
    expect(ccClass('/videos/RCE.mp4', 'PUT')).toBe('dynamic');
  });

  it('ignores a query string when matching the extension', () => {
    expect(ccClass('/js/main.js?v=3', 'GET')).toBe('asset');
  });
});

describe('cc class budgets are independent ledgers', () => {
  // Small budgets via env; each test uses its own IP so the module ledger
  // (shared across the suite) never leaks between them.
  const ENV = { SITE_WAF_CC_RATE: '3', SITE_WAF_CC_BLOCK_MS: '5000', SITE_WAF_CC_ASSET_RATE: '50', SITE_WAF_CC_ASSET_BLOCK_MS: '1000' };
  const ip = (n) => `203.0.113.${n}`;

  it('a page of assets cannot exhaust the dynamic budget', async () => {
    for (let i = 0; i < 20; i++) {
      const r = await wafRequest(
        mk('https://htp.sh/htp-critical.css', { headers: { 'x-forwarded-for': ip(1) } }),
        ENV,
        NO_COUNT,
      );
      expect(r.action, `asset ${i}`).toBe('pass');
    }
    // The API budget is untouched by those 20 asset requests.
    for (let i = 0; i < 3; i++) {
      const r = await wafRequest(
        mk('https://htp.sh/api/thing', { headers: { 'x-forwarded-for': ip(1) } }),
        ENV,
        NO_COUNT,
      );
      expect(r.action, `dynamic ${i}`).toBe('pass');
    }
    const over = await wafRequest(mk('https://htp.sh/api/thing', { headers: { 'x-forwarded-for': ip(1) } }), ENV, NO_COUNT);
    expect(over.action).toBe('block');
    expect(over.status).toBe(429);
    expect(over.rule).toBe('cc:rate:dynamic');
  });

  it('an asset flood is still bounded, and reports its own class', async () => {
    let last = null;
    for (let i = 0; i < 55; i++) {
      last = await wafRequest(mk('https://htp.sh/videos/RCE.mp4', { headers: { 'x-forwarded-for': ip(2) } }), ENV, NO_COUNT);
    }
    expect(last.action).toBe('block');
    expect(last.status).toBe(429);
    expect(last.rule).toBe('cc:rate:asset');
  });

  it('a blocked asset request does not slide the ban forward', async () => {
    const cfg = { ratePerMinute: 2, windowMs: 60000, blockMs: 5000 };
    const w = new Map();
    ccCheck(w, 'asset:1.1.1.1', cfg, 0);
    ccCheck(w, 'asset:1.1.1.1', cfg, 1);
    const first = ccCheck(w, 'asset:1.1.1.1', cfg, 2, { extend: false });
    expect(first.blocked).toBe(true);
    // extend:false is what gate 13 now passes for the asset class: the ban
    // still expires on schedule (set at t=2, 5000ms -> 2002ms left at t=3000).
    const later = ccCheck(w, 'asset:1.1.1.1', cfg, 3000, { extend: false });
    expect(later.remainingMs).toBe(2002);
    // The dynamic class still slides, preserving the anti-DDoS behaviour.
    const dw = new Map();
    ccCheck(dw, 'dynamic:1.1.1.1', cfg, 0);
    ccCheck(dw, 'dynamic:1.1.1.1', cfg, 1);
    ccCheck(dw, 'dynamic:1.1.1.1', cfg, 2, { extend: true });
    expect(ccCheck(dw, 'dynamic:1.1.1.1', cfg, 3000, { extend: true }).remainingMs).toBeGreaterThan(2000);
  });
});

describe('cc per-IP limiter', () => {
  it('blocks a burst exceeding rate and keeps blocking for blockMs', () => {
    const cfg = { ratePerMinute: 2, windowMs: 60000, blockMs: 5000 };
    const w = new Map();
    expect(ccCheck(w, '1.2.3.4', cfg, 0).blocked).toBe(false);
    expect(ccCheck(w, '1.2.3.4', cfg, 1).blocked).toBe(false);
    const third = ccCheck(w, '1.2.3.4', cfg, 2);
    expect(third.blocked).toBe(true);
    expect(third.remainingMs).toBe(5000);
    expect(ccCheck(w, '1.2.3.4', cfg, 100).blocked).toBe(true);
  });

  it('resets after the block window elapses', () => {
    const cfg = { ratePerMinute: 1, windowMs: 60000, blockMs: 5000 };
    const w = new Map();
    ccCheck(w, '1.2.3.4', cfg, 0);
    expect(ccCheck(w, '1.2.3.4', cfg, 1).blocked).toBe(true);
    expect(ccCheck(w, '1.2.3.4', cfg, 5001).blocked).toBe(false);
  });

  it('tracks each ip independently', () => {
    const cfg = { ratePerMinute: 1, windowMs: 60000, blockMs: 5000 };
    const w = new Map();
    ccCheck(w, '1.2.3.4', cfg, 0);
    expect(ccCheck(w, '1.2.3.4', cfg, 1).blocked).toBe(true);
    expect(ccCheck(w, '5.6.7.8', cfg, 1).blocked).toBe(false);
  });

  it('extend=true slides the ban forward while the attacker keeps requesting', () => {
    const cfg = { ratePerMinute: 1, windowMs: 60000, blockMs: 5000 };
    const w = new Map();
    expect(ccCheck(w, '9.9.9.9', cfg, 0).blocked).toBe(false);
    const first = ccCheck(w, '9.9.9.9', cfg, 1, { extend: true });
    expect(first.blocked).toBe(true);
    expect(first.remainingMs).toBe(5000);
    // Still banned at t=2500: ban re-slides to 2500+5000+(5001-2500)=10001.
    expect(ccCheck(w, '9.9.9.9', cfg, 2500, { extend: true }).blocked).toBe(true);
    const reSlid = ccCheck(w, '9.9.9.9', cfg, 5000, { extend: true });
    expect(reSlid.blocked).toBe(true);
    expect(reSlid.remainingMs).toBeGreaterThan(5000);
    // Beyond the ORIGINAL expiry it is still hard-banned (t=10001-ish).
    expect(ccCheck(w, '9.9.9.9', cfg, 10000, { extend: true }).blocked).toBe(true);
    // Once it finally stops asking, the ban lapses and it may re-accumulate.
    expect(ccCheck(w, '9.9.9.9', cfg, 99999, { extend: true }).blocked).toBe(false);
  });
});

describe('helpers', () => {
  it('matchAny returns the first matching rule or null', () => {
    const matchers = [{ note: 'ua#1', level: 'high', re: /sqlmap/ }, { note: 'ua#2', level: 'high', re: /nikto/ }];
    expect(matchAny('Mozilla sqlmap', matchers)).toEqual(expect.objectContaining({ note: 'ua#1' }));
    expect(matchAny('Mozilla', matchers)).toBeNull();
    expect(matchAny('', matchers)).toBeNull();
    expect(matchAny(null, matchers)).toBeNull();
  });

  it('wafBlockResponse is a strict no-store 403 carrying the rule header', () => {
    const res = wafBlockResponse(403, 'user-agent:user-agent#16');
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-htp-waf-rule')).toBe('user-agent:user-agent#16');
    expect(res.headers.get('content-type')).toContain('text/html');
  });

  it('advertises the pinned upstream engine', () => {
    expect(WAF_ENGINE).toMatch(/^ngx_waf-(\d|[a-f])+-compat$/);
  });
});
describe('scored gate 12 internals', () => {
  // Build matchers exactly as src/waf.js does, including the (?i) strip, so this
  // test cannot drift from production behaviour.
  const compiled = postRules.map((r) => {
    const hasInline = r.rule.startsWith('(?i)');
    return {
      note: r.note,
      level: r.level,
      weight: typeof r.weight === 'number' ? r.weight : 3,
      re: new RegExp(r.rule.replace(/^\(\?i\)/, ''), hasInline ? 'i' : ''),
    };
  });

  it('exposes the AI prompt routes and nothing else', () => {
    expect(AI_PROMPT_ROUTES).toEqual(['/chat/api/']);
    expect(isAiPromptRoute('/chat/api/ask')).toBe(true);
    expect(isAiPromptRoute('/osint/api/analyze')).toBe(false);
    expect(isAiPromptRoute('/upload')).toBe(false);
  });

  it('gives every post rule a numeric weight', () => {
    for (const r of postRules) expect(typeof r.weight, r.note).toBe('number');
  });

  it('weights bare-word rules at 1 and attack-syntax rules at 3', () => {
    const bare = compiled.filter((m) => m.weight === 1).map((m) => m.note);
    expect(bare).toEqual(['post#13', 'post#16']);
  });

  it('runs every rule and accumulates, never early-exiting', () => {
    const { score, hits } = scoreBody('java.lang AND system( AND document.cookie', compiled);
    expect(hits.length).toBe(3);
    expect(score).toBe(1 + 1 + 3);
  });

  it('returns zero for text that matches nothing', () => {
    const { score, hits } = scoreBody('how do I chain two wgcf wireguard hops', compiled);
    expect(score).toBe(0);
    expect(hits).toEqual([]);
  });

  it('does not throw on an empty or non-string body', () => {
    expect(scoreBody('', compiled).score).toBe(0);
    expect(scoreBody(null as unknown as string, compiled).score).toBe(0);
  });

  it('hard-fails a non-AI route on a single weight-1 match', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.8' },
        body: 'payload=system(',
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toBe('post:post#13');
  });

  it('tallies monitor hits for the status route, bounded', async () => {
    const before = Object.keys(wafMonitorStats()).length;
    await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'what is document.cookie' }] }),
      }),
      {},
      NO_COUNT,
    );
    const stats = wafMonitorStats();
    expect(Object.keys(stats).length).toBeGreaterThanOrEqual(before);
    expect(Object.keys(stats).some((k) => k.startsWith('post:score:'))).toBe(true);
  });
});
