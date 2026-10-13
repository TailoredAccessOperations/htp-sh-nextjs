/**
 * waf.js — the WAF engine.
 *
 * Origin: a compressed port of ngx_waf (ADD-SP, BSD-3-Clause), extended with
 *   · web-server hardening from the nginx-admins-handbook installer philosophy
 *     (strict HTTP method allowlist → 405; decoded-path URL scan), and
 *   · DoS mitigation from the Nginx-Lua-Anti-DDoS playbook (request-shape
 *     limits, a header-inspection gate, a multi-range flood filter, sliding
 *     ban extension, and an env-gated Under-Attack client-puzzle challenge).
 *
 * Every check runs against the incoming request. There are no external calls,
 * no filesystem access, and no network egress of any kind.
 *
 * GATE ORDER (first match wins):
 *    1 ip → 2 method → 3 challenge → 4 structure → 5 url → 6 args
 *   → 7 cookie → 8 referer → 9 user-agent → 10 header-all → 11 range
 *   → 12 body → 13 cc
 *
 * STATUS CODES are specific, not a blanket 403:
 *   405 method · 429 cc · 414 uri · 400 args/min-body · 431 headers
 *   416 range · 413 body · 417 expect · (default 403) everything else
 *
 * `SITE_WAF_MONITOR_ONLY=1` converts every block into a pass + a
 * `monitorRule` tag, so rules can be tuned against real traffic before they
 * are allowed to block.
 *
 * Gate 13 keeps two per-IP ledgers — 'asset' for cacheable files (large
 * budget, short block, never extends a ban) and 'dynamic' for documents, API
 * routes and mutating methods (strict budget, sliding ban). Rule ids carry the
 * class: `cc:rate:asset` vs `cc:rate:dynamic`.
 *
 * FAILURE POSTURE: the engine fails OPEN. Any exception inside inspection is
 * caught by `wafRequest()` and turned into a pass, because an availability
 * outage is worse than a missed rule. See docs/SECURITY.md.
 *
 * Rule patterns are data-driven from data/waf/*.json (see
 * scripts/build-waf-rules.mjs). Do not hand-edit those files.
 */

import urlRules from '../data/waf/url.json';
import methodRules from '../data/waf/method.json';
import argsRules from '../data/waf/args.json';
import postRules from '../data/waf/post.json';
import cookieRules from '../data/waf/cookie.json';
import refererRules from '../data/waf/referer.json';
import uaRules from '../data/waf/user-agent.json';
import headerRules from '../data/waf/header.json';
import whiteUrlRules from '../data/waf/white-url.json';
import whiteRefRules from '../data/waf/white-referer.json';
import ipBlackRules from '../data/waf/ip-black.json';
import ipWhiteRules from '../data/waf/ip-white.json';
import ccCfg from '../data/waf/cc.json';
import { ipKey, readBounded, trimLedger } from './shared.js';
import { CHALLENGE_COOKIE, challengeSecretFor, verifyChallengeToken } from './waf-challenge.js';

/** Provenance string. Surfaces on the control plane so you know what you're running. */
export const WAF_ENGINE =
  'edge-kit-waf/1.0 (ngx_waf-458b6a62e26c201bc72e1366e87e775fab7d9efa-compat)';

/** Gate 12 inspection ceiling (bytes). Larger bodies are skipped, not blocked. */
export const WAF_BODY_CAP = 32 * 1024;

/** Gate 13 ledger capacity per class (per-isolate, in-memory). */
const CC_LEDGER_CAP = 512;

/** Diagnostic header carrying the rule that fired (block responses). */
export const WAF_RULE_HEADER = 'x-waf-rule';

/** Diagnostic header carrying the rule that *would* have fired (monitor mode). */
export const WAF_MONITOR_HEADER = 'x-waf-monitor';

/**
 * Gate 2: allowlist of verbs your routes actually serve. Anything else is not
 * served and is blocked with 405. OPTIONS is kept for CORS preflight.
 * `PUT`/`PATCH`/`DELETE` are rejected like any other verb unless you add them
 * here — extend this set deliberately when you add a mutating route.
 */
export const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS']);

/**
 * Request-shape ceilings (Nginx-Lua-Anti-DDoS-inspired). Every value except
 * `expectMinLen` / `rangeSpecCap` is env-tunable; see docs/CONFIGURATION.md.
 */
export const LIMITS = {
  maxHeaders: 500,
  maxArgs: 1000,
  maxUriLen: 2000,
  minBody: 2,
  maxBody: 1_000_000,
  maxRanges: 100,
  expectMinLen: 128,
  rangeSpecCap: 4096,
};

/** Extensions the static pipeline serves as cacheable files → 'asset' class. */
const ASSET_EXT =
  /\.(?:css|m?js|json|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mov|m4v|mp3|ogg|oga|wav|flac|txt|xml|pdf|zip|webmanifest)$/i;

/** Path prefixes that always cost Worker CPU (overridable via env). */
const DEFAULT_API_PREFIXES = ['api'];

const compile = (list) =>
  list.map((r) => {
    // Upstream rules are PCRE: a bare leading `(?i)` inline flag, which JS
    // RegExp rejects. Rule data stays byte-identical to upstream; strip the
    // flag here and use the JS `i` flag instead.
    const hasInline = r.rule.startsWith('(?i)');
    return {
      name: r.name || '',
      note: r.note,
      level: r.level,
      // Must be carried through: scoreBody() reads it off the compiled
      // matcher, and omitting it silently makes every rule default to max
      // weight. See compile() in scripts/build-waf-rules.mjs for the writer.
      weight: typeof r.weight === 'number' ? r.weight : 3,
      re: new RegExp(r.rule.replace(/^\(\?i\)/, ''), hasInline ? 'i' : ''),
    };
  });

const MATCHERS = {
  url: compile(urlRules),
  method: compile(methodRules),
  args: compile(argsRules),
  post: compile(postRules),
  cookie: compile(cookieRules),
  referer: compile(refererRules),
  'user-agent': compile(uaRules),
  header: compile(headerRules),
  'white-url': compile(whiteUrlRules),
  'white-referer': compile(whiteRefRules),
};
const IP_BLACK = buildIpMatcher(ipBlackRules);
const IP_WHITE = buildIpMatcher(ipWhiteRules);

const counters = { blocked: 0, cc429: 0, passed: 0 };
const ccLedger = new Map();

/**
 * Tally of monitor-only rule hits, surfaced by the control plane. Gate 12 on
 * prompt routes lands here (see scoreBody) so weights can be tuned from real
 * traffic instead of guesswork.
 *
 * Bounded for the same reason ccLedger is: the tag embeds the matched rule
 * notes, so an attacker could otherwise mint unbounded distinct keys. Capped
 * by insertion order — a full map drops the next distinct tag rather than
 * evicting a useful one.
 */
const MONITOR_TALLY_CAP = 512;
const monitorTally = new Map();

function recordMonitorRule(tag) {
  const n = (monitorTally.get(tag) || 0) + 1;
  if (!monitorTally.has(tag) && monitorTally.size >= MONITOR_TALLY_CAP) return;
  monitorTally.set(tag, n);
}

/** Read-only snapshot of monitor-only hits, for the status route. */
export function wafMonitorStats() {
  return Object.fromEntries(monitorTally);
}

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
 * CIDR matcher for IPv4 + IPv6. Entries may be bare addresses or `addr/prefix`.
 * Bare v4 = /32, bare v6 = /128. Pure; unit-tested directly.
 * Invalid entries are skipped at build time rather than throwing at boot.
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
      for (const r of v4) if (((n & r.mask) >>> 0) === r.addr) return true;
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
 * Fixed-window in-memory per-IP limiter.
 *
 * Exceeding `ratePerMinute` within `windowMs` blocks the key for `blockMs`.
 * With `opts.extend`, a key that keeps asking while banned *slides* the ban
 * forward (Nginx-Lua-Anti-DDoS), so it stays blocked for as long as the flood
 * continues plus `blockMs` after it stops.
 *
 * Per-isolate and in-memory — see docs/SECURITY.md § "Rate limiting is best
 * effort". It is a second layer, not your primary DoS control.
 */
export function ccCheck(windows, key, cfg, now, opts = {}) {
  let e = windows.get(key);
  if (!e) e = { count: 0, start: now, blockUntil: 0 };
  if (e.blockUntil > now) {
    if (opts.extend) {
      e.blockUntil = now + cfg.blockMs + (e.blockUntil - now);
    }
    windows.set(key, e);
    return { blocked: true, remainingMs: e.blockUntil - now };
  }
  if (now - e.start >= cfg.windowMs) {
    e.start = now;
    e.count = 0;
  }
  e.count += 1;
  if (e.count > cfg.ratePerMinute) {
    if (opts.extend && e.blockUntil > now) {
      e.blockUntil = now + cfg.blockMs + (e.blockUntil - now);
    } else {
      e.blockUntil = now + cfg.blockMs;
    }
    e.start = now;
    e.count = 0;
    windows.set(key, e);
    return { blocked: true, remainingMs: e.blockUntil - now };
  }
  windows.set(key, e);
  trimLedger(windows, CC_LEDGER_CAP);
  return { blocked: false };
}

function pinStatus(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 403;
}

/**
 * Parse an int from a wrangler var, falling back to `d`.
 *
 * An EMPTY or whitespace-only string must fall back, not coerce to 0. The
 * wrangler idiom is to declare every var and leave the ones you are not using
 * as `""` — `+""` is 0, which is finite, so a naive check turns
 * `"SITE_WAF_CC_RATE": ""` into a rate limit of ZERO: every request blocked.
 */
function toInt(v, d) {
  if (v === undefined || v === null || v === true || v === false) return d;
  if (typeof v === 'string' && v.trim() === '') return d;
  const n = +v;
  return Number.isFinite(n) ? n : d;
}

/** Split a comma-separated env list into a normalized, de-duplicated array. */
function list(envValue, fallback = []) {
  const raw = envValue == null ? '' : String(envValue);
  if (raw.trim() === '') return fallback.slice();
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Resolve WAF behavior from wrangler vars (strings) with hard defaults.
 * Pure — safe to call per request; it does no I/O.
 */
export function wafConfig(env = {}) {
  const challenge = String(env.SITE_WAF_CHALLENGE || 'auto');
  const secret = challengeSecretFor(env);
  return {
    enabled: env.SITE_WAF_ENABLED !== '0',
    blockStatus: pinStatus(env.SITE_WAF_BLOCK_STATUS),
    cc: {
      ratePerMinute: toInt(env.SITE_WAF_CC_RATE, ccCfg.ratePerMinute),
      blockMs: toInt(env.SITE_WAF_CC_BLOCK_MS, ccCfg.blockMs),
      windowMs: ccCfg.windowMs,
      // Asset class (gate 13): cacheable, edge-served files get their own,
      // much larger budget. A page load is ~36 requests and media playback
      // adds a Range request per chunk, so charging assets against the API
      // budget locks whole pages — CSS included — out of the WAF's own
      // control plane.
      assetRatePerMinute: toInt(env.SITE_WAF_CC_ASSET_RATE, ccCfg.assetRatePerMinute),
      assetBlockMs: toInt(env.SITE_WAF_CC_ASSET_BLOCK_MS, ccCfg.assetBlockMs),
    },
    monitor: env.SITE_WAF_MONITOR_ONLY === '1',
    extendBans: env.SITE_WAF_EXTEND_BANS !== '0',
    limits: {
      maxHeaders: toInt(env.SITE_WAF_MAX_HEADERS, LIMITS.maxHeaders),
      maxArgs: toInt(env.SITE_WAF_MAX_ARGS, LIMITS.maxArgs),
      maxUriLen: toInt(env.SITE_WAF_MAX_URI_LEN, LIMITS.maxUriLen),
      minBody: toInt(env.SITE_WAF_MIN_BODY, LIMITS.minBody),
      maxBody: toInt(env.SITE_WAF_MAX_BODY, LIMITS.maxBody),
      maxRanges: toInt(env.SITE_WAF_MAX_RANGES, LIMITS.maxRanges),
      expectMinLen: LIMITS.expectMinLen,
      rangeSpecCap: LIMITS.rangeSpecCap,
    },
    // Path prefixes always charged to the strict 'dynamic' budget, regardless
    // of extension (e.g. 'api', or 'api,internal').
    apiPrefixes: list(env.SITE_WAF_API_PREFIXES, DEFAULT_API_PREFIXES),
    // Path prefixes whose body is natural-language prompt text with no SQL /
    // shell / filesystem sink behind it. Gate 12 SCORES these instead of
    // blocking. Empty by default — see isAiPromptRoute().
    promptRoutes: list(env.SITE_WAF_PROMPT_ROUTES, []),
    challenge: {
      mode: challenge === '0' || challenge === '1' ? challenge : 'auto',
      threshold: toInt(env.SITE_WAF_CHALLENGE_THRESHOLD, 100),
      secret,
      // When no operator secret is configured the challenge cannot be signed
      // safely, so it is NOT armed. See challengeSecretFor().
      armed: !!env.SITE_WAF_SECRET,
    },
  };
}

const tryDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const escaper = /[.*+?^${}()|[\]\\]/g;
const parseCookie = (cookie, name) => {
  if (!cookie) return null;
  const m = new RegExp(`(?:^|;\\s*)${name.replace(escaper, '\\$&')}=([^;]+)`).exec(cookie);
  return m ? m[1] : null;
};

const countActiveBans = (now) => {
  let active = 0;
  for (const e of ccLedger.values()) if (e.blockUntil > now) active += 1;
  return active;
};

/**
 * Header-inspection rule hit: name-scoped on one header, or `name: '*'` = all
 * headers (the all-header scan catches payloads in a header nobody thought to
 * name — `x-probe: /.git/config`).
 */
const headerRuleHit = (request, rule) => {
  if (rule.name === '*') {
    for (const value of request.headers.values()) {
      if (rule.re.test(value)) return true;
    }
    return false;
  }
  const value = request.headers.get(rule.name);
  return value != null && rule.re.test(value);
};

/** Only these content types are body-scanned (gate 12). */
const BODY_CONTENT_TYPES = ['text/', 'application/json', 'application/x-www-form-urlencoded'];
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Gate-13 request class. Only GET/HEAD of a known asset extension is 'asset';
 * documents, clean routes, API paths and every mutating method stay 'dynamic'.
 *
 * Deliberately fail-safe: anything unrecognised is charged to the strict
 * budget, so a newly added route can never be born unthrottled. If you add a
 * heavy asset type, add its extension to ASSET_EXT — do not widen this
 * function to "optimistically" classify unknown paths as assets.
 */
export function ccClass(pathname, method = 'GET', apiPrefixes = DEFAULT_API_PREFIXES) {
  if (!/^(?:GET|HEAD)$/i.test(String(method))) return 'dynamic';
  const path = String(pathname || '/');
  for (const p of apiPrefixes) {
    if (p && (path === `/${p}` || path.startsWith(`/${p}/`) || path.startsWith(`/${p}?`))) {
      return 'dynamic';
    }
  }
  if (ASSET_EXT.test(path.split('?')[0])) return 'asset';
  return 'dynamic';
}

/**
 * Paths whose body is natural-language text handed straight to a model or
 * upstream text sink. There is no SQL, shell or filesystem sink behind such a
 * payload, so gate 12's SQLi/RCE signatures match the exact *topics* the
 * application exists to discuss.
 *
 * Kept deliberately narrow, and EMPTY by default. A route qualifies only when
 * ALL of these hold:
 *   1. the body is free text, not a structured query that drives a sink;
 *   2. the route itself caps length and message count; and
 *   3. nothing downstream executes the text.
 *
 * `/osint/api` style routes must NOT be listed: their query really does drive
 * outbound fetches, so its args/SSRF rules still protect something real.
 *
 * Gates 1-11 and 13 (IP, method, shape/size, url, args, cookie, referer, UA,
 * headers, range, per-IP CC) all still apply to these routes.
 *
 * Even so, prompt routes are SCORED, never blocked: on the reference corpus the
 * highest-scoring legitimate security question (6: "union all select
 * user,password from accounts") outscored four genuine attacks (3: "; id",
 * "169.254.169.254", "WAITFOR DELAY", "gopher://"). A single threshold cannot
 * separate topic from intent when there is no sink, so the score is recorded as
 * telemetry and enforcement stays on the gates that do have sinks.
 */
export function isAiPromptRoute(path, promptRoutes = []) {
  return promptRoutes.some((p) => p && path.startsWith(p));
}

/**
 * Score a body against every post rule. Runs ALL rules, never early-exits.
 *
 * Weight 3 means the regex already embeds the syntax that makes the text an
 * attack (a shell/SQL metacharacter, a scheme, a tag, or a keyword-plus-clause
 * pairing). Weight 1 is a bare word that is also ordinary topic vocabulary on
 * a security-focused site — `system(`, `eval(`, `java.lang`.
 *
 * Callers on prompt routes treat the score as telemetry, not a verdict.
 */
export function scoreBody(text, matchers) {
  let score = 0;
  const hits = [];
  for (const m of matchers) {
    if (m.re.test(text)) {
      const weight = typeof m.weight === 'number' ? m.weight : 3;
      score += weight;
      hits.push({ note: m.note, weight });
    }
  }
  return { score, hits };
}

/**
 * Read the gate-12 clone under WAF_BODY_CAP, preserving readBounded()'s null
 * semantics. Worker runtime: clone.body is a WHATWG ReadableStream →
 * readBounded. Node/node-fetch test runtime: body is a Node stream (no
 * getReader) → cap via arrayBuffer so oversized bodies still return null
 * instead of throwing open.
 */
async function readBodyForGate(request) {
  const clone = request.clone();
  if (!clone.body || typeof clone.body.getReader === 'function') {
    return readBounded(clone, WAF_BODY_CAP);
  }
  const raw = await clone.arrayBuffer().catch(() => null);
  return raw && raw.byteLength <= WAF_BODY_CAP ? raw : null;
}

/**
 * The verdict for one request. Announced as a typedef (rather than inlining
 * the shape in two places) so every returned object literal is CONTEXTUALLY
 * typed — that is what keeps `action` narrowed to the literal union instead of
 * being widened to `string`, which in turn is what makes the caller's
 * `r.action === 'block'` comparisons type-safe.
 *
 * @typedef {object} WafDecision
 * @property {'pass'|'block'|'challenge'} action
 * @property {number} [status]   HTTP status for a block (403 / 413 / 429 / 416)
 * @property {string} [rule]     short rule id, e.g. 'sqli:drop table' or 'limit:args'
 * @property {number} [remainingMs] how much longer the ban lasts
 * @property {string} [monitorRule] rule that would have fired in monitor mode
 * @property {string} [bypassed]  gate that allowed the request past
 * @property {string} [ip]        client IP the engine judged; set on 'challenge'
 *                                  so the caller can bind the token to it
 * @property {boolean} [disabled] WAF switched off via SITE_WAF_ENABLED=0
 * @property {boolean} [failedOpen] engine threw; request allowed through anyway
 */

/**
 * Run the gate sequence. See wafRequest() for the fail-open wrapper.
 *
 * @param {Request} request
 * @param {ReturnType<typeof wafConfig>} conf
 * @returns {Promise<WafDecision>}
 */
async function inspectRequest(request, conf) {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = ipKey(request);
  const now = Date.now();

  /** @type {(rule: string, status?: number) => WafDecision} */
  const block = (rule, status = conf.blockStatus) => ({ action: 'block', status, rule });
  /** @type {(rule: string, status?: number) => WafDecision} */
  const fail = (rule, status) =>
    conf.monitor ? { action: 'pass', monitorRule: rule } : block(rule, status);

  // Gate 1 — IP black/white. Whitelist wins: it bypasses every later gate.
  if (IP_WHITE.size > 0 && IP_WHITE.check(ip)) return { action: 'pass', bypassed: 'ip-white' };
  if (IP_BLACK.size > 0 && IP_BLACK.check(ip)) return fail(`ip:${ip}`);

  // Gate 2 — HTTP method allowlist (405 for TRACE/CONNECT/PUT/...)
  const method = request.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    const mMethod = matchAny(method, MATCHERS.method);
    return fail(mMethod ? `method:${mMethod.note}` : `method:deny-${method}`, 405);
  }

  // Gate 3 — Under-Attack challenge. Explicit mode '1' always gates; 'auto'
  // gates once active bans exceed the threshold. A valid signed cookie passes
  // through; everything else gets the puzzle page. Never arms without an
  // operator secret (an unkeyed challenge is forgeable from source).
  const ch = conf.challenge;
  const underAttack =
    ch.armed && (ch.mode === '1' || (ch.mode === 'auto' && countActiveBans(now) >= ch.threshold));
  if (underAttack) {
    const token = parseCookie(request.headers.get('cookie'), CHALLENGE_COOKIE);
    const ok = await verifyChallengeToken(ch.secret, ip, token, now);
    if (!ok) {
      if (conf.monitor) return { action: 'pass', monitorRule: 'challenge:required' };
      // The IP travels with the verdict because challengePage() must bind the
      // token to it, and the caller has no other way to learn which IP the
      // engine actually judged (it may have come from a proxy header).
      return { action: 'challenge', ip };
    }
  }

  const lim = conf.limits;

  // Gate 4 — request structure (cheap header/URI-shape ceilings)
  if (path.length + url.search.length > lim.maxUriLen) return fail('limit:uri', 414);
  let headerCount = 0;
  for (const value of request.headers.values()) {
    headerCount += Array.isArray(value) ? value.length : 1;
  }
  if (headerCount > lim.maxHeaders) return fail('limit:headers', 431);
  if ([...url.searchParams].length > lim.maxArgs) return fail('limit:args', 400);
  const clen = Number(request.headers.get('content-length') || '0');
  if (Number.isInteger(clen) && clen > 0) {
    if (clen < lim.minBody) return fail('limit:min-body', 400);
    if (clen > lim.maxBody) return fail('limit:max-body', 413);
  }
  if (
    (request.headers.get('expect') || '').toLowerCase() === '100-continue' &&
    clen > 0 &&
    clen < lim.expectMinLen
  ) {
    return fail('limit:expect', 417);
  }

  // Whitelisted URL → bypass inspection gates 5-13 for that path
  if (MATCHERS['white-url'].length > 0 && matchAny(path, MATCHERS['white-url'])) {
    return { action: 'pass', bypassed: 'white-url' };
  }

  // Gate 5 — URL path, raw AND single-decoded (percent-encoding traversal
  // like `/..%2f..%2fetc/passwd` only matches after decoding).
  const mUrl = matchAny(path, MATCHERS.url) ?? matchAny(tryDecode(path), MATCHERS.url);
  if (mUrl) return fail(`url:${mUrl.note}`);

  // Gate 6 — decoded query args
  const mArgs = matchAny(tryDecode(url.search.slice(1)), MATCHERS.args);
  if (mArgs) return fail(`args:${mArgs.note}`);

  // Gate 7 — cookie header (raw)
  const mCookie = matchAny(request.headers.get('cookie'), MATCHERS.cookie);
  if (mCookie) return fail(`cookie:${mCookie.note}`);

  // Gate 8 — referer (whitelisted referers bypass this gate only)
  const referer = request.headers.get('referer');
  if (MATCHERS['white-referer'].length > 0 && matchAny(referer, MATCHERS['white-referer'])) {
    /* allowed through the referer gate; continue */
  } else {
    const mRef = matchAny(referer, MATCHERS.referer);
    if (mRef) return fail(`referer:${mRef.note}`);
  }

  // Gate 9 — user-agent
  const mUa = matchAny(request.headers.get('user-agent'), MATCHERS['user-agent']);
  if (mUa) return fail(`user-agent:${mUa.note}`);

  // Gate 10 — header inspection (name-scoped + all-header scan)
  for (const rule of MATCHERS.header) {
    if (headerRuleHit(request, rule)) return fail(`header:${rule.note}`);
  }

  // Gate 11 — multi-range flood filter (100-segment cap). Catches
  // slowloris-style thousand-segment Range blasts before routing, which
  // would otherwise make your own media handler do the work.
  if (method === 'GET' || method === 'HEAD') {
    const rangeHdr = request.headers.get('range');
    if (rangeHdr) {
      if (rangeHdr.length > lim.rangeSpecCap) return fail('range:size', 416);
      let commas = 0;
      for (let i = 0; i < rangeHdr.length; i++) {
        if (rangeHdr.charCodeAt(i) === 44) commas += 1;
      }
      if (commas + 1 > lim.maxRanges) return fail('range:segments', 416);
    }
  }

  // Gate 12 — body (textual content-types only; clone, never consume).
  // Prompt routes are scored as telemetry and always pass; every other route
  // keeps hard first-match. Oversized bodies are skipped, not blocked.
  if (BODY_METHODS.has(request.method)) {
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    if (BODY_CONTENT_TYPES.some((k) => ct.includes(k))) {
      const buf = await readBodyForGate(request);
      const text = buf ? tryDecode(new TextDecoder().decode(buf)) : '';
      if (isAiPromptRoute(path, conf.promptRoutes)) {
        const { score, hits } = scoreBody(text, MATCHERS.post);
        if (hits.length) {
          const tag = `post:score:${score}:${hits.map((h) => h.note).join('+')}`;
          recordMonitorRule(tag);
          return { action: 'pass', monitorRule: tag };
        }
      } else {
        const mPost = matchAny(text, MATCHERS.post);
        if (mPost) return fail(`post:${mPost.note}`);
      }
    }
  }

  // Gate 13 — per-IP rate limit → 429. Two classes, two ledgers: cacheable
  // assets (and the Range requests media streaming legitimately produces) are
  // charged to a separate, larger budget and never extend a ban — otherwise a
  // page loading its own assets kept its ban alive for the length of the load.
  // Dynamic routes keep the strict budget and the sliding ban, which is where
  // the DoS exposure actually is.
  const cls = ccClass(path, request.method, conf.apiPrefixes);
  const budget =
    cls === 'asset'
      ? {
          ratePerMinute: conf.cc.assetRatePerMinute,
          blockMs: conf.cc.assetBlockMs,
          windowMs: conf.cc.windowMs,
        }
      : {
          ratePerMinute: conf.cc.ratePerMinute,
          blockMs: conf.cc.blockMs,
          windowMs: conf.cc.windowMs,
        };
  const d = ccCheck(ccLedger, cls + ':' + ip, budget, now, {
    extend: conf.extendBans && cls === 'dynamic',
  });
  if (d.blocked) {
    if (conf.monitor) return { action: 'pass', monitorRule: 'cc:rate:' + cls };
    return {
      action: 'block',
      status: 429,
      rule: 'cc:rate:' + cls,
      remainingMs: d.remainingMs,
    };
  }

  return { action: 'pass' };
}

/**
 * Full gate sequence for one request.
 *
 * @param {Request} request
 * @param {import("./types.js").Env} env   wrangler vars + bindings
 * @param {{offCount?: boolean}} [opts] offCount skips counter increments (used
 *        by the self-test probe so it does not pollute live stats).
 * @returns {Promise<WafDecision>}
 *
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
    } else if (r.action !== 'challenge') {
      counters.passed += 1;
    }
    return r;
  } catch (err) {
    console.error('[waf] engine failed; failing open for availability', err);
    return { action: 'pass', failedOpen: true };
  }
}

/** Cumulative counters for this isolate since cold start. */
export function getWafCounters() {
  return { ...counters };
}

/** How many rules are compiled per gate (sanity check after a rules update). */
export function getRuleCounts() {
  return {
    url: MATCHERS.url.length,
    method: MATCHERS.method.length,
    args: MATCHERS.args.length,
    post: MATCHERS.post.length,
    cookie: MATCHERS.cookie.length,
    referer: MATCHERS.referer.length,
    'user-agent': MATCHERS['user-agent'].length,
    header: MATCHERS.header.length,
    'white-url': MATCHERS['white-url'].length,
    'white-referer': MATCHERS['white-referer'].length,
    'ip-black': IP_BLACK.size,
    'ip-white': IP_WHITE.size,
  };
}

const BLOCK_LABELS = {
  405: 'Method Not Allowed',
  413: 'Content Too Large',
  414: 'URI Too Long',
  416: 'Range Not Satisfiable',
  417: 'Expectation Failed',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
};

/**
 * Strict block body: minimal dark HTML, `no-store`, and the rule id in a
 * diagnostic header. Deliberately low-information — it tells a legitimate
 * operator which rule fired without handing an attacker a rule inventory.
 */
export function wafBlockResponse(status, rule, extra = {}) {
  const label = BLOCK_LABELS[status] || 'Forbidden';
  const body =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="robots" content="noindex,nofollow"><title>${status} ${label}</title></head>` +
    `<body style="background:#0d1117;color:#c9d1d9;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;padding:2rem">` +
    `<h1>${status} ${label}</h1><p>Request blocked.</p></body></html>`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      [WAF_RULE_HEADER]: rule,
      ...extra,
    },
  });
}
