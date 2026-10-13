# htp.sh WAF Module (ngx_waf port) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Compress ngx_waf (BSD-3, ADD-SP) into a data-driven WAF module protecting every request to the htp.sh worker at a single choke point, with a hidden `/waf` watchdog page + `/api/waf/status` / `/api/waf/self-test` endpoints.

**Architecture:** Rule patterns carried verbatim from `ngx_waf`'s `assets/rules/*` into `data/waf/*.json`; a pure `src/waf.js` engine compiles them once at import and runs 8 gates (IP → URL → args → cookie → referer → UA → body → CC) as the first step of `fetch()`. Strict 403/429 blocks, configurable via `SITE_WAF_*` wrangler vars, `SITE_WAF_MONITOR_ONLY=1` escape hatch.

**Tech Stack:** Cloudflare Worker (ESM, esbuild/wrangler), Vitest (node env, node-fetch globals via `tests/setup.ts`), vanilla JS, no new dependencies, no API keys, zero external network in tests.

## Global Constraints

- Repo root is a personal dotfiles-style git repo (AGENTS.md): **only ever `git add <explicit paths>`; never `git add .` / `git status` project-scoped.** Commits below are best-effort — per repo policy, only stage/commit when the user explicitly asks; otherwise pause after verification and report.
- Tests must stay **network-free** (`tests/setup.ts` uses node-fetch; integration tests run `wrangler dev` on :8787 and must own that port — see existing `worker.integration.test.ts` beforeAll/afterAll).
- Existing suite is 42 tests; new WAF code must not regress them (page fetch statuses/headers, osint/chat validation flow, media, upload).
- Existing security layer (`src/security.js`) CSP is strict: `script-src 'self'` only, **no `unsafe-inline`** — the watchdog page MUST use an external JS file (`/js/waf-watchdog.js`), never inline `<script>`.
- `public/*.html` is minified **in place** by `scripts/build-money.mjs` on `npm run build` — inline content persists through build.
- CC ledger is per-isolate (approximate, like `throttleBy`); do not add KV/DO/Durable-Object state.
- Port-probe guardrails on `/osint/api/probe` and city→IP synthetic mapping are deliberate — do not touch.
- Gate 7 (body) consumes only a **clone** of the request so `/upload`'s `request.formData()` on the original is untouched.
- Rule text in `data/waf/*.json` is byte-identical to upstream; upstream patterns are PCRE with a leading `(?i)` inline-flag that JS `RegExp` rejects. The engine's `compile()` and the data test strip only that leading flag and use the JS `i` flag instead (verified: all 101 rules compile post-strip).

---

### Task 1: WAF rule data + vendor attribution

**Files:**
- Create: `scripts/build-waf-rules.mjs`
- Create: `data/waf/url.json`, `data/waf/args.json`, `data/waf/post.json`, `data/waf/cookie.json`, `data/waf/referer.json`, `data/waf/user-agent.json`, `data/waf/white-url.json`, `data/waf/white-referer.json`, `data/waf/ip-black.json`, `data/waf/ip-white.json`, `data/waf/cc.json`
- Create: `vendor/ngx_waf/NOTICE.txt`
- Create: `tests/waf-data.unit.test.ts`

**Interfaces:**
- Produces: `data/waf/*.json` consumed by Task 2's `src/waf.js`. Rule entry shape: `{ rule: "regex-verbatim-from-ngx_waf", note: "<class>#<line>", level: "high" }`. IP/white exception files are empty arrays by default. `cc.json` = `{ "ratePerMinute": 100, "blockMs": 30000, "windowMs": 60000 }`.

- [ ] **Step 1: Locate the upstream clone (clone if absent)**

The ngx_waf clone lives at `/var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf`. If missing, re-create at the pinned commit:

```bash
git clone --quiet https://github.com/ADD-SP/ngx_waf.git /var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf
cd /var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf
git checkout --quiet 458b6a62e26c201bc72e1366e87e775fab7d9efa
```

Verify: `ls /var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf/assets/rules` shows `url args post cookie referer user-agent white-url white-referer ipv4 ipv6 advanced` (only the six non-empty files carry rules).

- [ ] **Step 2: Write the generator script**

`scripts/build-waf-rules.mjs`:

```js
#!/usr/bin/env node
/**
 * Generate data/waf/*.json from ngx_waf's assets/rules files (ADD-SP, BSD-3).
 * Rule strings are copied byte-identical from upstream; the generator is the
 * only writer of these files so fidelity is guaranteed by construction.
 *
 *   node scripts/build-waf-rules.mjs [--src <upstream-assets/rules>] [-o <outDir>] [--check]
 *
 * --check   verifies committed JSON still matches upstream (parity guard).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DEFAULT_SRC = '/var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf/assets/rules';
const DEFAULT_OUT = resolve('data/waf');
const RULE_FILES = ['url', 'args', 'post', 'cookie', 'referer', 'user-agent'];
const EXCEPTION_FILES = ['white-url', 'white-referer', 'ip-black', 'ip-white'];
const CC_DEFAULTS = { ratePerMinute: 100, blockMs: 30000, windowMs: 60000 };

function loadLines(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '');
}

function build(srcDir) {
  const out = {};
  for (const name of RULE_FILES) {
    out[name] = loadLines(join(srcDir, name)).map((rule, i) => ({
      rule,
      note: `${name}#${i + 1}`,
      level: 'high',
    }));
  }
  for (const name of EXCEPTION_FILES) out[name] = [];
  out.cc = CC_DEFAULTS;
  return out;
}

function writeAll(outDir, data) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, value] of Object.entries(data)) {
    writeFileSync(join(outDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  }
}

function check(srcDir, outDir) {
  const data = build(srcDir);
  let bad = 0;
  for (const [name, value] of Object.entries(data)) {
    const committed = JSON.parse(readFileSync(join(outDir, `${name}.json`), 'utf8'));
    if (JSON.stringify(committed) !== JSON.stringify(value)) {
      console.error(`MISMATCH: ${name}.json`);
      bad += 1;
    } else {
      console.log(`OK: ${name}.json (${Array.isArray(value) ? value.length : 'config'})`);
    }
  }
  if (bad > 0) process.exit(1);
}

const args = process.argv.slice(2);
const srcDir = args.includes('--src') ? args[args.indexOf('--src') + 1] : DEFAULT_SRC;
const outDir = args.includes('-o') ? resolve(args[args.indexOf('-o') + 1]) : DEFAULT_OUT;
if (args.includes('--check')) check(srcDir, outDir);
else writeAll(outDir, build(srcDir));
```

- [ ] **Step 3: Generate the data files**

```bash
mkdir -p data/waf vendor/ngx_waf
node scripts/build-waf-rules.mjs
ls data/waf
```

Expected: eleven `*.json` files appear (six populated rule sets, four empty `[]` exception files, `cc.json`).

- [ ] **Step 4: Parity check**

```bash
node scripts/build-waf-rules.mjs --check
```

Expected: `OK: url.json (6)`, `args.json (22)`, `post.json (19)`, `cookie.json (20)`, `referer.json (6)`, `user-agent.json (28)` and `OK:` for the four empty lists + cc.json; exit code 0.

- [ ] **Step 5: Write the vendor notice**

`vendor/ngx_waf/NOTICE.txt`:

```
ngx_waf — official_build rule sets
Copyright (c) 2020, ADD-SP (https://github.com/ADD-SP/ngx_waf)
License: BSD 3-Clause

This project distributes the default inspection rule patterns from ngx_waf
(regex strings only, verbatim from assets/rules/* at commit
458b6a62e26c201bc72e1366e87e775fab7d9efa). No C source code is copied.

BSD 3-Clause License

Copyright (c) 2020, ADD-SP
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

- [ ] **Step 6: Write the data-integrity test**

`tests/waf-data.unit.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const readWaf = (name: string) => JSON.parse(readFileSync(join('data', 'waf', name), 'utf8'));

describe('waf rule data (ngx_waf port)', () => {
  const COUNTS: Record<string, number> = {
    url: 6,
    args: 22,
    post: 19,
    cookie: 20,
    referer: 6,
    'user-agent': 28,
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
    expect(readWaf('cc.json')).toEqual({ ratePerMinute: 100, blockMs: 30000, windowMs: 60000 });
  });
});
```

- [ ] **Step 7: Run the test to verify it passes**

```bash
npx vitest run tests/waf-data.unit.test.ts
```

Expected: PASS (4 tests, 0 external network).

- [ ] **Step 8: Commit (only if the user has authorized commits)**

```bash
git add data/waf scripts/build-waf-rules.mjs vendor/ngx_waf/NOTICE.txt tests/waf-data.unit.test.ts
git commit -m "feat(waf): port ngx_waf rule data + generator + vendor notice"
```

---

### Task 2: WAF engine (`src/waf.js`)

**Files:**
- Create: `src/waf.js`
- Create: `tests/waf.unit.test.ts`

**Interfaces:**
- Consumes: `data/waf/*.json` from Task 1; `ipKey` from `src/ai.js:67`; `readBounded` from `src/api-util.js:19`.
- Produces (consumed by Tasks 3–4):
  - `export const WAF_ENGINE` — string `'ngx_waf-458b6a62e26c201bc72e1366e87e775fab7d9efa-compat'`
  - `export async function wafRequest(request, env, opts) → {action:'pass'} | {action:'pass', bypassed} | {action:'pass', monitorRule} | {action:'block', status, rule, remainingMs?}`
  - `export function wafConfig(env) → {enabled, blockStatus, cc:{ratePerMinute, blockMs, windowMs}, monitor}`
  - `export function getWafCounters() → {blocked, cc429, passed}`
  - `export function getRuleCounts() → {url, args, post, cookie, referer, 'user-agent', 'white-url', 'white-referer', 'ip-black', 'ip-white'}`
  - `export function buildIpMatcher(entries) → {size, check(ip)}`
  - `export function matchAny(target, matchers) → matcher | null` (matcher = `{note, level, re}`)
  - `export function ccCheck(windows, ip, cfg, now) → {blocked, remainingMs}`
  - `export function wafBlockResponse(status, rule) → Response`
  - `export const WAF_BODY_CAP` — `32 * 1024`

- [ ] **Step 1: Write the failing engine test**

`tests/waf.unit.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import {
  wafRequest,
  wafConfig,
  buildIpMatcher,
  matchAny,
  ccCheck,
  wafBlockResponse,
  WAF_ENGINE,
  WAF_BODY_CAP,
} from '../src/waf.js';

const mk = (url = 'https://htp.sh/', init: RequestInit = {}) => new Request(url, init);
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

  it('blocks SQLi in JSON request bodies at gate 7', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'select 1 from users' }] }),
      }),
      {},
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toContain('post');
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
    const big = JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(50000) + ' select 1 from users' }] });
    const r = await wafRequest(
      mk('https://htp.sh/chat/api/ask', {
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

  it('pins block status from config', async () => {
    const r = await wafRequest(mk('/', { headers: { 'user-agent': 'sqlmap/1.0' } }), { SITE_WAF_BLOCK_STATUS: '444' }, NO_COUNT);
    expect(r.status).toBe(444);
    expect(wafConfig({ SITE_WAF_BLOCK_STATUS: 'abc' }).blockStatus).toBe(403);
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
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
npx vitest run tests/waf.unit.test.ts
```

Expected: FAIL — import error, `src/waf.js` does not exist.

- [ ] **Step 3: Write the engine**

`src/waf.js`:

```js
/**
 * htp WAF engine — a compressed port of ngx_waf (ADD-SP, BSD-3).
 * Rule patterns are data-driven from data/waf/*.json (copied verbatim from
 * upstream assets/rules/*). Zero external calls; every check runs against the
 * incoming request. Gate order (ngx_waf waf_priority default):
 *   1 ip → 2 url → 3 args → 4 cookie → 5 referer → 6 user-agent → 7 body → 8 cc
 * Block = strict 403 (429 for cc). SITE_WAF_MONITOR_ONLY=1 logs, never blocks.
 */
import urlRules from '../data/waf/url.json';
import argsRules from '../data/waf/args.json';
import postRules from '../data/waf/post.json';
import cookieRules from '../data/waf/cookie.json';
import refererRules from '../data/waf/referer.json';
import uaRules from '../data/waf/user-agent.json';
import whiteUrlRules from '../data/waf/white-url.json';
import whiteRefRules from '../data/waf/white-referer.json';
import ipBlackRules from '../data/waf/ip-black.json';
import ipWhiteRules from '../data/waf/ip-white.json';
import ccCfg from '../data/waf/cc.json';
import { ipKey } from './ai.js';
import { readBounded } from './api-util.js';

export const WAF_ENGINE = 'ngx_waf-458b6a62e26c201bc72e1366e87e775fab7d9efa-compat';
export const WAF_BODY_CAP = 32 * 1024; // gate 7 inspection ceiling (bytes)
const CC_LEDGER_CAP = 512;

const compile = (list) =>
  list.map((r) => {
    // Upstream rules are PCRE: a bare leading `(?i)` inline-flag, which JS
    // RegExp rejects. Data stays byte-identical; strip that flag and use the
    // JS `i` flag instead.
    const hasInline = r.rule.startsWith('(?i)');
    return { note: r.note, level: r.level, re: new RegExp(r.rule.replace(/^\(\?i\)/, ''), hasInline ? 'i' : '') };
  });

const MATCHERS = {
  url: compile(urlRules),
  args: compile(argsRules),
  post: compile(postRules),
  cookie: compile(cookieRules),
  referer: compile(refererRules),
  'user-agent': compile(uaRules),
  'white-url': compile(whiteUrlRules),
  'white-referer': compile(whiteRefRules),
};
const IP_BLACK = buildIpMatcher(ipBlackRules);
const IP_WHITE = buildIpMatcher(ipWhiteRules);

const counters = { blocked: 0, cc429: 0, passed: 0 };
const ccLedger = new Map();

function ip4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return -1;
  let n = 0;
  for (const p of parts) {
    const o = Number(p);
    if (!Number.isInteger(o) || o < 0 || o > 255) return -1;
    n = (n << 8) | o;
  }
  return n >>> 0;
}

function ip6ToBigInt(ip) {
  const ts = ip.split('::');
  let head;
  if (ts.length === 2) {
    const left = ts[0] ? ts[0].split(':') : [];
    const right = ts[1] ? ts[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return -1n;
    head = [...left, ...Array(missing).fill('0'), ...right];
  } else if (ts.length === 1) {
    head = ts[0].split(':');
  } else {
    return -1n;
  }
  if (head.length !== 8) return -1n;
  let n = 0n;
  for (const g of head) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return -1n;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

function bigMask(bits, total) {
  if (bits <= 0) return 0n;
  if (bits >= total) return (1n << BigInt(total)) - 1n;
  return ((1n << BigInt(bits)) - 1n) << BigInt(total - bits);
}

/**
 * CIDR matcher for IPv4 + IPv6. Entries may be bare addresses or
 * `addr/prefix`. Bare v4 = /32, bare v6 = /128. Pure; unit-tested directly.
 */
export function buildIpMatcher(entries) {
  const v4 = [];
  const v6 = [];
  for (const cidr of entries) {
    const slash = cidr.indexOf('/');
    const addr = slash >= 0 ? cidr.slice(0, slash) : cidr;
    const bits = slash >= 0 ? Number(cidr.slice(slash + 1)) : addr.includes(':') ? 128 : 32;
    if (addr.includes(':')) {
      const n = ip6ToBigInt(addr);
      if (n === -1n) continue;
      v6.push({ addr: n, mask: bigMask(bits, 128) });
    } else {
      const n = ip4ToInt(addr);
      if (n === -1) continue;
      v4.push({ addr: n, mask: (0xffffffff << (32 - bits)) >>> 0 });
    }
  }
  return {
    size: entries.length,
    check(ip) {
      if (ip.includes(':')) {
        const n = ip6ToBigInt(ip);
        if (n === -1n) return false;
        for (const r of v6) if ((n & r.mask) === r.addr) return true;
        return false;
      }
      const n = ip4ToInt(ip);
      if (n === -1) return false;
      for (const r of v4) if ((n & r.mask) === r.addr) return true;
      return false;
    },
  };
}

/** First matching matcher (or null). Decodes nothing — callers pre-decode. */
export function matchAny(target, matchers) {
  if (target == null || target === '') return null;
  for (const m of matchers) {
    if (m.re.test(target)) return m;
  }
  return null;
}

/**
 * Fixed-window in-memory per-IP limiter (per-isolate, like throttleBy).
 * Exceeding rate within windowMs blocks the IP for blockMs.
 */
export function ccCheck(windows, ip, cfg, now) {
  let e = windows.get(ip);
  if (!e) e = { count: 0, start: now, blockUntil: 0 };
  if (e.blockUntil > now) {
    windows.set(ip, e);
    return { blocked: true, remainingMs: e.blockUntil - now };
  }
  if (now - e.start >= cfg.windowMs) {
    e.start = now;
    e.count = 0;
  }
  e.count += 1;
  if (e.count > cfg.ratePerMinute) {
    e.blockUntil = now + cfg.blockMs;
    e.start = now;
    e.count = 0;
    windows.set(ip, e);
    return { blocked: true, remainingMs: cfg.blockMs };
  }
  windows.set(ip, e);
  if (windows.size > CC_LEDGER_CAP) {
    for (const k of windows.keys()) {
      windows.delete(k);
      if (windows.size <= CC_LEDGER_CAP / 2) break;
    }
  }
  return { blocked: false };
}

function pinStatus(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 403;
}

function toInt(v, d) {
  return Number.isFinite(+v) ? +v : d;
}

/** Resolve WAF behavior from wrangler vars (strings) with hard defaults. */
export function wafConfig(env = {}) {
  return {
    enabled: env.SITE_WAF_ENABLED !== '0',
    blockStatus: pinStatus(env.SITE_WAF_BLOCK_STATUS),
    cc: {
      ratePerMinute: toInt(env.SITE_WAF_CC_RATE, ccCfg.ratePerMinute),
      blockMs: toInt(env.SITE_WAF_CC_BLOCK_MS, ccCfg.blockMs),
      windowMs: ccCfg.windowMs,
    },
    monitor: env.SITE_WAF_MONITOR_ONLY === '1',
  };
}

const tryDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const BODY_CONTENT_TYPES = ['text/', 'application/json', 'application/x-www-form-urlencoded'];
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

async function inspectRequest(request, conf) {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = ipKey(request);

  const block = (rule) => ({ action: 'block', status: conf.blockStatus, rule });
  const fail = (rule) => (conf.monitor ? { action: 'pass', monitorRule: rule } : block(rule));

  // Gate 1 — IP black/white
  if (IP_WHITE.size > 0 && IP_WHITE.check(ip)) return { action: 'pass', bypassed: 'ip-white' };
  if (IP_BLACK.size > 0 && IP_BLACK.check(ip)) return fail(`ip:${ip}`);

  // Whitelisted URL → bypass inspection gates 2–7 for that path
  if (MATCHERS['white-url'].length > 0 && matchAny(path, MATCHERS['white-url'])) {
    return { action: 'pass', bypassed: 'white-url' };
  }

  // Gate 2 — URL path
  const mUrl = matchAny(path, MATCHERS.url);
  if (mUrl) return fail(`url:${mUrl.note}`);

  // Gate 3 — decoded query args
  const mArgs = matchAny(tryDecode(url.search.slice(1)), MATCHERS.args);
  if (mArgs) return fail(`args:${mArgs.note}`);

  // Gate 4 — cookie header (raw)
  const mCookie = matchAny(request.headers.get('cookie'), MATCHERS.cookie);
  if (mCookie) return fail(`cookie:${mCookie.note}`);

  // Gate 5 — referer (whitelisted referers bypass)
  const referer = request.headers.get('referer');
  if (MATCHERS['white-referer'].length > 0 && matchAny(referer, MATCHERS['white-referer'])) {
    /* allowed through the referer gate; continue below */
  } else {
    const mRef = matchAny(referer, MATCHERS.referer);
    if (mRef) return fail(`referer:${mRef.note}`);
  }

  // Gate 6 — user-agent
  const mUa = matchAny(request.headers.get('user-agent'), MATCHERS['user-agent']);
  if (mUa) return fail(`user-agent:${mUa.note}`);

  // Gate 7 — body (inspect only textual content-types; clone, never consume)
  if (BODY_METHODS.has(request.method)) {
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    if (BODY_CONTENT_TYPES.some((k) => ct.includes(k))) {
      const buf = await readBounded(request.clone(), WAF_BODY_CAP);
      const text = buf ? tryDecode(new TextDecoder().decode(buf)) : '';
      const mPost = matchAny(text, MATCHERS.post);
      if (mPost) return fail(`post:${mPost.note}`);
    }
  }

  // Gate 8 — CC per-IP rate limit → 429
  const d = ccCheck(ccLedger, ip, conf.cc, Date.now());
  if (d.blocked) return { action: 'block', status: 429, rule: 'cc:rate', remainingMs: d.remainingMs };

  return { action: 'pass' };
}

/**
 * Full gate sequence for one request. opts.offCount skips counter
 * increments (used by the internal self-test probe).
 * Any engine exception fails OPEN (availability first) — never 500s the site.
 */
export async function wafRequest(request, env, opts = {}) {
  const conf = wafConfig(env);
  if (!conf.enabled) return { action: 'pass', disabled: true };
  try {
    const r = await inspectRequest(request, conf);
    if (opts.offCount) return r;
    if (r.action === 'block') {
      if (r.status === 429) counters.cc429 += 1;
      else counters.blocked += 1;
    } else {
      counters.passed += 1;
    }
    return r;
  } catch (err) {
    console.error('[waf] engine failed; fail-open for availability', err);
    return { action: 'pass', failedOpen: true };
  }
}

export function getWafCounters() {
  return { ...counters };
}

export function getRuleCounts() {
  return {
    url: MATCHERS.url.length,
    args: MATCHERS.args.length,
    post: MATCHERS.post.length,
    cookie: MATCHERS.cookie.length,
    referer: MATCHERS.referer.length,
    'user-agent': MATCHERS['user-agent'].length,
    'white-url': MATCHERS['white-url'].length,
    'white-referer': MATCHERS['white-referer'].length,
    'ip-black': IP_BLACK.size,
    'ip-white': IP_WHITE.size,
  };
}

/** Strict block body: minimal dark HTML, no-store, rule header for debugging. */
export function wafBlockResponse(status, rule, extra = {}) {
  const label = status === 429 ? 'Too Many Requests' : 'Forbidden';
  const body =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="robots" content="noindex,nofollow"><title>${status} ${label}</title></head>` +
    `<body style="background:#0d1117;color:#c9d1d9;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;padding:2rem">` +
    `<h1>${status} ${label}</h1><p>Request blocked by htp WAF.</p></body></html>`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-htp-waf-rule': rule,
      ...extra,
    },
  });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

```bash
npx vitest run tests/waf.unit.test.ts tests/waf-data.unit.test.ts
```

Expected: PASS. Watch for the `oversized bodies` case — it must return `pass` because `readBounded(…, WAF_BODY_CAP)` returns `null` for a 50 KB body (WAF_BODY_CAP = 32 KB).

- [ ] **Step 5: Run the full existing pre-wire suite to confirm no regression**

```bash
npx vitest run tests/ai.unit.test.ts tests/chat-parser.unit.test.ts tests/data.unit.test.ts tests/proxy.unit.test.ts
```

Expected: PASS (network-free unit suites only; integration suite is wired in Task 3+).

- [ ] **Step 6: Commit (only if the user has authorized commits)**

```bash
git add src/waf.js tests/waf.unit.test.ts
git commit -m "feat(waf): pure 8-gate WAF engine (ngx_waf port)"
```

---

### Task 3: Wire the choke point into the worker

**Files:**
- Modify: `src/index.js:459` (fetch body) — insert WAF gate, extract `route()`, add monitor header pass.
- Modify: `src/index.js:161-171` (CLEAN_ROUTES) — add `/waf`, `/waf/`.
- Modify: `wrangler.jsonc` (vars) — add `SITE_WAF_*`.
- Modify: `tests/worker.integration.test.ts` — add WAF integration cases.

**Interfaces:**
- Consumes: from `src/waf.js` (Task 2): `wafRequest`, `wafBlockResponse`.
- Produces: a `route(...)` internal function (replaces in-place branch returns) so `fetch()` can (a) run the WAF first and (b) stamp `x-htp-waf-monitor` on monitor hits without per-handler duplication.

- [ ] **Step 1: Write the failing integration tests**

Append to `tests/worker.integration.test.ts` (inside the existing `describe('Cloudflare Worker integration (local)', …)` block, after the last test):

```ts
it('serves /waf and /waf/ (hidden watchdog)', async () => {
  for (const path of ['/waf', '/waf/']) {
    const res = await fetchWorker(path);
    expect(res.status).toBe(200);
    expect(res.body).toContain('watchdog');
  }
});

it('returns /api/waf/status with engine + rule counts', async () => {
  const res = await fetchWorker('/api/waf/status');
  expect(res.status).toBe(200);
  const s = JSON.parse(res.body);
  expect(s.ok).toBe(true);
  expect(s.engine).toMatch(/^ngx_waf-/);
  expect(s.rules['user-agent']).toBe(28);
  expect(s.rules.url).toBe(6);
  expect(s.rules.args).toBe(22);
  expect(typeof s.counters.blocked).toBe('number');
  expect(typeof s.counters.passed).toBe('number');
});

it('strictly blocks attack tooling with a 403 + rule header', async () => {
  const res = await fetchWorker('/', { headers: { 'user-agent': 'sqlmap/1.0' } });
  expect(res.status).toBe(403);
  expect(res.headers.get('x-htp-waf-rule')).toContain('user-agent');
  expect(res.headers.get('cache-control')).toBe('no-store');
});

it('blocks SQLi in query args on a protected page', async () => {
  const res = await fetchWorker('/osint/?q=union%20select');
  expect(res.status).toBe(403);
  expect(res.headers.get('x-htp-waf-rule')).toContain('args');
});

it('passes normal traffic without WAF headers', async () => {
  const res = await fetchWorker('/money/');
  expect(res.status).toBe(200);
  expect(res.headers.get('x-htp-waf-rule')).toBeNull();
  expect(res.headers.get('x-htp-waf-monitor')).toBeNull();
});
```

- [ ] **Step 2: Run the integration suite to verify the new tests fail**

```bash
npx vitest run tests/worker.integration.test.ts
```

Expected: `waf.unit`-independent — the four new tests FAIL (404 on `/waf/`, no `/api/waf/status`, no 403), the 8 pre-existing integration tests still PASS (route untouched so far).

- [ ] **Step 3: Add wrangler vars**

In `wrangler.jsonc`, extend the `vars` object (after the existing `SITE_SECURITY_*` entries):

```jsonc
    // htp WAF (src/waf.js) — ngx_waf port. Strict block (403; 429 for cc).
    // SITE_WAF_MONITOR_ONLY="1" air-gaps the module to log + x-htp-waf-monitor
    // header instead of blocking. ip-white.json / white-url.json can whitelist.
    "SITE_WAF_ENABLED": "1",
    "SITE_WAF_BLOCK_STATUS": "403",
    "SITE_WAF_CC_RATE": "100",
    "SITE_WAF_CC_BLOCK_MS": "30000",
    "SITE_WAF_MONITOR_ONLY": "0",
```

- [ ] **Step 4: Modify CLEAN_ROUTES**

In `src/index.js`, extend the CLEAN_ROUTES map (`src/index.js:161`):

```js
const CLEAN_ROUTES = {
  "/": "/index.html",
  "/money": "/money.html",
  "/money/": "/money.html",
  "/love": "/love.html",
  "/love/": "/love.html",
  "/osint": "/osint/index.html",
  "/osint/": "/osint/index.html",
  "/chat": "/chat/index.html",
  "/chat/": "/chat/index.html",
  "/waf": "/waf.html",
  "/waf/": "/waf.html",
};
```

- [ ] **Step 5: Add the WAF import**

At the top of `src/index.js`, next to the existing imports (`src/index.js:20-23`):

```js
import { wafRequest, wafBlockResponse } from './waf.js';
```

- [ ] **Step 6: Restructure fetch() — WAF gate + monitor stamp**

Replace everything between `export default {` and the closing `};` (`src/index.js:459-505`) with:

```js
export default {
  async fetch(request, env, ctx) {
    const totalStart = performance.now();
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    // wrangler dev rewrites the request URL to the route host (e.g. htp.sh),
    // but leaves the true `Host:` header alone — use it to detect local dev
    // so localhost preview flows through the full edge-proxy pipeline.
    const incomingHost = (request.headers.get("host") || url.host).toLowerCase().replace(/:\d+$/, "");
    // wrangler dev rewrites BOTH the request URL and `Host:` header to the
    // route host (htp.sh), so host-based detection is useless there — use the
    // dev-only IS_LOCAL_DEV var (defined in gitignored .env, never deployed).
    const isDev = env.IS_LOCAL_DEV === "1" || incomingHost === "localhost" || incomingHost === "127.0.0.1" || incomingHost === "[::1]" || incomingHost.endsWith(".localhost");
    const isOrigin = host === ORIGIN_HOST || request.headers.get(ORIGIN_MARKER) === "1";

    // WAF choke point — first gate for every request, before any dispatch.
    const waf = await wafRequest(request, env);
    if (waf.action === "block") {
      return applyResponseSecurity(wafBlockResponse(waf.status, waf.rule), request, env);
    }

    try {
      const res = await route(request, env, ctx, totalStart, url, host, isOrigin, isDev);
      if (waf.action === "pass" && waf.monitorRule) {
        res.headers.set("x-htp-waf-monitor", waf.monitorRule);
      }
      return res;
    } catch (error) {
      console.error("[Error] Worker execution failed:", error);
      const res = new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "X-Debug-Error-Hex": "0x" + (500).toString(16),
        },
      });
      return applyResponseSecurity(res, request, env);
    }
  },
};

/**
 * Dispatch one request to the correct handler. Extracted from fetch() so the
 * WAF gate + monitor header can wrap it uniformly.
 */
async function route(request, env, ctx, totalStart, url, host, isOrigin, isDev) {
  logActionHex("Router & Method Guard", performance.now() - totalStart, env);
  if (request.method === "POST" && url.pathname.startsWith("/upload") && !isOrigin) {
    return await handleUpload(request, env, totalStart);
  }

  // Visual AI GEOINT API — /osint/api/analyze (POST), /osint/api/reverse (GET).
  // Handled before the static pipeline: no edge cache, no HTML rewrite.
  if (url.pathname.startsWith("/osint/api/")) {
    return await handleOsint(request, env, ctx);
  }

  // Ephemeral AI chat — /chat/api/ask (POST). Handled before the static
  // pipeline: no edge cache, no HTML rewrite.
  if (url.pathname.startsWith("/chat/api/")) {
    return await handleChat(request, env, ctx);
  }

  return await serveAssets(request, env, ctx, totalStart, { useCache: !isOrigin, devOrigin: isDev });
}
```

- [ ] **Step 7: Run the integration suite to verify the new tests pass**

```bash
npx vitest run tests/worker.integration.test.ts
```

Expected: all 12 integration tests PASS. `Note:` `/waf` still 404s here because `public/waf.html` is created in Task 4 — the `/waf` test above will keep failing until then. If so, run only the non-`/waf` tests now:

```bash
npx vitest run tests/worker.integration.test.ts -t "blocks attack tooling"
npx vitest run tests/worker.integration.test.ts -t "returns /api/waf/status"
npx vitest run tests/worker.integration.test.ts -t "blocks SQLi"
npx vitest run tests/worker.integration.test.ts -t "passes normal traffic"
```

Expected: PASS for those four. The `/waf` route is asserted green in Task 4.

- [ ] **Step 8: Commit (only if the user has authorized commits)**

```bash
git add src/index.js wrangler.jsonc tests/worker.integration.test.ts
git commit -m "feat(waf): gate every request at the fetch() choke point"
```

---

### Task 4: WAF status API + hidden watchdog page

**Files:**
- Create: `src/waf-api.js`
- Create: `public/waf.html`
- Create: `public/js/waf-watchdog.js`
- Modify: `src/index.js` (route) — add `/api/waf/*` branch + import.
- Modify: `tests/worker.integration.test.ts` — finish the `/waf` + self-test cases.

**Interfaces:**
- Consumes: `json`, `error` from `src/api-util.js:97,105`; `WAF_ENGINE`, `getRuleCounts`, `getWafCounters`, `getWafConfig`, `wafRequest` from `src/waf.js` (Task 2).
- Produces: `handleWafApi(request, env)` (route: `GET /api/waf/status`, `GET /api/waf/self-test`); watchdog assets.

- [ ] **Step 1: Write the status + self-test handler**

`src/waf-api.js`:

```js
/**
 * htp WAF control plane — /api/waf/status (config + rule counts + counters)
 * and /api/waf/self-test (proves the engine blocks a crafted hostile request
 * in-process, without emitting any external traffic).
 */
import { json, error } from './api-util.js';
import { WAF_ENGINE, getRuleCounts, getWafCounters, wafConfig as getWafConfig, wafRequest } from './waf.js';

const PROBE_UA = 'sqlmap/1.0';

export async function handleWafApi(request, env) {
  const url = new URL(request.url);

  if (url.pathname === '/api/waf/status') {
    const conf = getWafConfig(env);
    return json({
      ok: true,
      engine: WAF_ENGINE,
      enabled: conf.enabled,
      config: {
        blockStatus: conf.blockStatus,
        cc: conf.cc,
        monitor: conf.monitor,
      },
      rules: getRuleCounts(),
      counters: getWafCounters(),
    });
  }

  if (url.pathname === '/api/waf/self-test') {
    // Crafted in-process probe (sqlmap UA — NO query arg, because gate 3
    // (args) runs before gate 6 (user-agent) and would report args#5
    // instead, defeating the "hits the UA gate" assertion). Runs the real
    // engine; offCount keeps its result out of the live counters.
    const probe = new Request('https://htp.sh/api/waf/self-test', {
      headers: { 'user-agent': PROBE_UA },
    });
    const r = await wafRequest(probe, env, { offCount: true });
    if (r.action === 'block') return json({ ok: true, blocked: true, status: r.status, rule: r.rule });
    return json({ ok: true, blocked: false });
  }

  return error(404, 'not_found', 'Unknown waf api route');
}
```

- [ ] **Step 2: Route `/api/waf/*` in the worker**

In `src/index.js`:
- Add import next to the others: `import { handleWafApi } from './waf-api.js';`
- Inside `route()`, after the `/chat/api/` branch and before `serveAssets`:

```js
  // WAF control plane — /api/waf/status, /api/waf/self-test.
  if (url.pathname.startsWith("/api/waf/")) {
    return await handleWafApi(request, env);
  }

  return await serveAssets(request, env, ctx, totalStart, { useCache: !isOrigin, devOrigin: isDev });
```

- [ ] **Step 3: Write the watchdog page (inline styles OK — CSP allows `'unsafe-inline'` for style-src; JS must stay external)**

`public/waf.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>HTP WAF watchdog</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0d1117; color: #c9d1d9; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 1.5rem; }
  h1 { font-size: 1.1rem; letter-spacing: .08em; color: #58a6ff; border-bottom: 1px solid #21262d; padding-bottom: .5rem; }
  .card { border: 1px solid #21262d; border-radius: 8px; padding: .75rem 1rem; margin: .5rem 0; max-width: 720px; }
  .label { color: #8b949e; text-transform: uppercase; font-size: .68rem; letter-spacing: .1em; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: .5rem; }
  .num { font-size: 1.3rem; color: #f0f6fc; }
  table { border-collapse: collapse; width: 100%; }
  td { padding: .15rem .4rem; border-bottom: 1px solid #161b22; }
  button { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; border-radius: 6px; padding: .4rem .8rem; font: inherit; cursor: pointer; }
  button:hover { border-color: #58a6ff; }
  .ok { color: #3fb950; }
  .bad { color: #f85149; }
</style>
</head>
<body>
<h1>HTP WAF watchdog</h1>
<div class="card"><span class="label">engine</span> <span id="engine">…</span></div>
<div class="card">
  <div class="grid">
    <div><span class="label">enabled</span><div class="num" id="enabled">…</div></div>
    <div><span class="label">block status</span><div class="num" id="block-status">…</div></div>
    <div><span class="label">cc (req/min)</span><div class="num" id="cc">…</div></div>
    <div><span class="label">mode</span><div class="num" id="mode">…</div></div>
  </div>
</div>
<div class="card"><span class="label">rules per class</span>
  <table id="rules"><tbody></tbody></table>
</div>
<div class="card"><span class="label">counters</span>
  <div class="grid">
    <div><span class="label">blocked</span><div class="num" id="c-blocked">…</div></div>
    <div><span class="label">cc 429</span><div class="num" id="c-cc">…</div></div>
    <div><span class="label">passed</span><div class="num" id="c-passed">…</div></div>
  </div>
</div>
<div class="card">
  <span class="label">self-test</span>
  <div style="margin-top: .5rem"><button id="selftest">Run self-test</button> <span id="selftest-out"></span></div>
</div>
<script src="/js/waf-watchdog.js" type="module"></script>
</body>
</html>
```

- [ ] **Step 4: Write the watchdog client (same-origin, `script-src 'self'`-safe)**

`public/js/waf-watchdog.js`:

```js
/**
 * htp WAF watchdog — hidden page (/waf). Polls /api/waf/status and runs the
 * /api/waf/self-test probe. External file on purpose: the site CSP has no
 * 'unsafe-inline', only 'self' for scripts.
 */
const el = (id) => document.getElementById(id);

async function loadStatus() {
  try {
    const res = await fetch('/api/waf/status');
    const s = await res.json();
    el('engine').textContent = s.engine;
    el('enabled').textContent = s.enabled ? 'ON' : 'OFF';
    el('enabled').className = s.enabled ? 'ok' : 'bad';
    el('block-status').textContent = String(s.config.blockStatus);
    el('cc').textContent = `${String(s.config.cc.ratePerMinute)} / min`;
    el('mode').textContent = s.config.monitor ? 'monitor' : 'block';
    el('mode').className = s.config.monitor ? 'bad' : 'ok';
    const tbody = el('rules').querySelector('tbody');
    tbody.textContent = '';
    for (const [cls, n] of Object.entries(s.rules)) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${cls}</td><td style="text-align:right">${String(n)}</td>`;
      tbody.appendChild(tr);
    }
    el('c-blocked').textContent = String(s.counters.blocked);
    el('c-cc').textContent = String(s.counters.cc429);
    el('c-passed').textContent = String(s.counters.passed);
  } catch (err) {
    el('engine').textContent = 'status fetch failed';
  }
}

async function runSelfTest() {
  const out = el('selftest-out');
  out.textContent = 'running…';
  out.className = '';
  try {
    const res = await fetch('/api/waf/self-test');
    const s = await res.json();
    if (s.ok && s.blocked) {
      out.textContent = `OK blocked (${s.rule}) → ${s.status}`;
      out.className = 'ok';
    } else {
      out.textContent = 'NOT blocked — monitor mode?';
      out.className = 'bad';
    }
  } catch (err) {
    out.textContent = 'error';
    out.className = 'bad';
  }
}

el('selftest').addEventListener('click', runSelfTest);
loadStatus();
setInterval(loadStatus, 10000);
```

- [ ] **Step 5: Finish the integration tests**

In `tests/worker.integration.test.ts`, add:

```ts
it('serves /waf and /waf/ (hidden watchdog)', async () => {
  for (const path of ['/waf', '/waf/']) {
    const res = await fetchWorker(path);
    expect(res.status).toBe(200);
    expect(res.body).toContain('watchdog');
  }
});

it('serves the watchdog client asset and reports self-test blocked', async () => {
  const js = await fetchWorker('/js/waf-watchdog.js');
  expect(js.status).toBe(200);
  expect(js.headers.get('content-type')).toMatch(/javascript/);
  const st = await fetchWorker('/api/waf/self-test');
  expect(st.status).toBe(200);
  const body = JSON.parse(st.body);
  expect(body.ok).toBe(true);
  expect(body.blocked).toBe(true);
  expect(body.rule).toContain('user-agent');
});

it('does not WAF-flag its own control plane', async () => {
  for (const path of ['/api/waf/status', '/js/waf-watchdog.js', '/waf/']) {
    const res = await fetchWorker(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-htp-waf-rule')).toBeNull();
  }
});
```

- [ ] **Step 6: Run the full test suite**

```bash
npx vitest run
```

Expected: PASS — 42 pre-existing + new unit/integration WAF tests. Kill stray `workerd` on :8787 first if the integration setup hangs (see `tests/worker.integration.test.ts` beforeAll).

- [ ] **Step 7: Build + dry-run**

```bash
npm run build
npm run dry-run
```

Expected: `build` minifies waf.html in place (watchdog JS intact as a separate file); `dry-run` lists the new `SITE_WAF_*` vars with no errors.

- [ ] **Step 8: Commit (only if the user has authorized commits)**

```bash
git add src/waf-api.js public/waf.html public/js/waf-watchdog.js src/index.js tests/worker.integration.test.ts
git commit -m "feat(waf): status API + hidden watchdog page"
```

---

### Task 5: Verify + deploy + live probe

**Files:**
- Deploy artifact: `wrangler deploy` (no file changes unless a probe reveals a bug).

- [ ] **Step 1: Full suite once more**

```bash
pkill -f workerd 2>/dev/null; sleep 1
npm test
```

Expected: all tests green.

- [ ] **Step 2: Deploy**

```bash
npm run deploy
```

Expected: success; note the new Version ID (e.g. `a14515ba-…` style).

- [ ] **Step 3: Live probes (cache-busted where relevant)**

```bash
curl -s -o /dev/null -w 'home %{http_code}\n' https://htp.sh/
curl -s -o /dev/null -w 'sqlmap-ua %{http_code}\n' -A 'sqlmap/1.0' https://htp.sh/
curl -s -o /dev/null -w 'sqli-arg %{http_code}\n' 'https://htp.sh/osint/?q=union%20select'
curl -s https://htp.sh/api/waf/status | head -c 400; echo
curl -s -o /dev/null -w 'waf-page %{http_code}\n' https://htp.sh/waf/
curl -s https://htp.sh/waf/ | grep -o 'watchdog' | head -1
```

Expected matrix:

| Probe | Expect |
|---|---|
| `home` | `200` |
| `sqlmap-ua` | `403` (plus `x-htp-waf-rule: user-agent:…` header on `-D`/`-i` inspection) |
| `sqli-arg` | `403` |
| `/api/waf/status` | JSON: `ok:true`, `rules.user-agent:28`, counters present |
| `waf-page` | `200` |
| grep | `watchdog` found |

- [ ] **Step 4: Visual smoke of the watchdog page**

Use `agent-browser` (see env notes) with a regular browser UA to open `https://htp.sh/waf/`, screenshot, and confirm the engine/rules/counters cards render (external `/js/waf-watchdog.js` loads under `script-src 'self'`; self-test button reports `OK blocked`).

- [ ] **Step 5: Commit (only if the user has authorized commits)**

```bash
git add wrangler.jsonc  # vars are already in from Task 3; leave as-is if nothing changed
```

No commit expected beyond prior tasks — this task's deliverable is the deployed, probed state. Report the deploy Version ID to the user.

---

## Self-Review Notes

- **Spec coverage:** every row of the feature catalog has a home — §2 rules → Task 1 data + Task 2 gates 2–7; CC → gate 8 + `ccCheck` (Task 2) + vars (Task 3); block status/priority → `pinStatus` + fixed gate order; monitoring header → Task 3 monitor stamp; status API + watchdog → Task 4; attribution → Task 1 NOTICE; deployment → Task 5.
- **Placeholders:** none — generator/engine/router/handlers/watchdog code is fully inline.
- **Type consistency:** `wafRequest → {action, status?, rule?, monitorRule?, remainingMs?, bypassed?, disabled?, failedOpen?}` is used identically in Task 3 (`waf.action === 'block'`, `waf.monitorRule`) and Task 4 (self-test `r.action === 'block'`); `wafBlockResponse(status, rule)` same args in both; `getRuleCounts()` keys `'user-agent'` match the watchdog renderer and the JSON `rules` map in both `status` and Task 4 integration asserts.
- **Known deployment caveat:** CC defaults `100 r/min` per IP. The full local integration suite makes ~60+ requests from one IP (`127.0.0.1`); running it twice within one minute can trip CC and flake a `200` expectation. Mitigation: keep window slides as designed; if observed, raise `SITE_WAF_CC_RATE` for dev or whitelist the loopback in `data/waf/ip-white.json`. Not changed pre-emptively to preserve the strict-block mandate.