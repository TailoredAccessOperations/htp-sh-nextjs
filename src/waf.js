/**
 * htp WAF engine — a compressed port of ngx_waf (ADD-SP, BSD-3), extended with
 * web-server hardening from the nginx-admins-handbook installer philosophy
 * (strict HTTP method allowlist → 405; decoded-path URL scan) and DoS
 * mitigation from the Nginx-Lua-Anti-DDoS playbook (request-shape limits, a
 * header-inspection gate, a multi-range flood filter, sliding ban extension,
 * and an env-gated Under-Attack client-puzzle challenge). Rule patterns are
 * data-driven from data/waf/*.json. Zero external calls; every check runs
 * against the incoming request.
 * Gate order:
 *   1 ip → 2 method → 3 challenge → 4 structure → 5 url → 6 args
 *   → 7 cookie → 8 referer → 9 user-agent → 10 header-all → 11 range
 *   → 12 body → 13 cc
 * Block = strict 403 (405 method, 429 cc, 414 URI, 400 args, 431 headers,
 * 416 range, 413 body, 417 expect). SITE_WAF_MONITOR_ONLY=1 logs, never
 * blocks.
 * Gate 13 keeps two per-IP ledgers — 'asset' for cacheable files (large
 * budget, short block, never extends a ban) and 'dynamic' for documents, API
 * routes and mutating methods (strict budget, sliding ban). Rule ids carry the
 * class: cc:rate:asset vs cc:rate:dynamic.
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
import { ipKey } from './ai.js';
import { readBounded } from './api-util.js';
import {
  CHALLENGE_COOKIE,
  verifyChallengeToken,
  challengePage,
} from './waf-challenge.js';

export const WAF_ENGINE = 'ngx_waf-458b6a62e26c201bc72e1366e87e775fab7d9efa-compat';
export const WAF_BODY_CAP = 32 * 1024; // gate 12 inspection ceiling (bytes)
const CC_LEDGER_CAP = 512;
// Gate-2 hardening (nginx-admins-handbook): allowlist of verbs the plan's
// routes use; anything else is not served and is blocked with 405. OPTIONS is
// kept for CORS preflight (api-util.js serves 204s). PUT/PATCH/DELETE are
// unused by the site's routes and now rejected like any other verb.
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'OPTIONS']);

// Request-shape ceilings (Nginx-Lua-Anti-DDoS-inspired). Env tunable.
const LIMITS = {
  maxHeaders: 500,
  maxArgs: 1000,
  maxUriLen: 2000,
  minBody: 2,
  maxBody: 1_000_000,
  maxRanges: 100,
  expectMinLen: 128,
  rangeSpecCap: 4096,
};

const compile = (list) =>
  list.map((r) => {
    // Upstream rules are PCRE: a bare leading `(?i)` inline-flag, which JS
    // RegExp rejects. Data stays byte-identical; strip that flag and use the
    // JS `i` flag instead.
    const hasInline = r.rule.startsWith('(?i)');
    return {
      name: r.name || '',
      note: r.note,
      level: r.level,
      // Must be carried through: scoreBody() reads it off the compiled matcher,
      // and omitting it silently makes every rule default to the max weight.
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
 * Tally of monitor-only rule hits, surfaced by /api/waf/status. Gate 12 on
 * prompt routes lands here (see scoreBody) so the weights can be tuned from
 * real traffic instead of guesswork.
 *
 * Bounded for the same reason ccLedger is: the tag embeds the matched rule
 * notes, so an attacker could otherwise mint unbounded distinct keys. Capped by
 * insertion order; a full map drops the next distinct tag rather than evicting
 * a useful one.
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
 * Fixed-window in-memory per-IP limiter (per-isolate, like throttleBy).
 * Exceeding rate within windowMs blocks the IP for blockMs.
 */
export function ccCheck(windows, ip, cfg, now, opts = {}) {
  let e = windows.get(ip);
  if (!e) e = { count: 0, start: now, blockUntil: 0 };
  if (e.blockUntil > now) {
    if (opts.extend) {
      // Nginx-Lua-Anti-DDoS ban extension: an IP that keeps hitting while
      // banned slides the ban forward, so it stays blocked for as long as the
      // flood continues (and for blockMs after it stops).
      e.blockUntil = now + cfg.blockMs + (e.blockUntil - now);
    }
    windows.set(ip, e);
    return { blocked: true, remainingMs: e.blockUntil - now };
  }
  if (now - e.start >= cfg.windowMs) {
    e.start = now;
    e.count = 0;
  }
  e.count += 1;
  if (e.count > cfg.ratePerMinute) {
    if (opts.extend && e.blockUntil > now) {
      // Nginx-Lua-Anti-DDoS behavior: an already-banned IP keeps re-baning,
      // so the ban slides forward for as long as the flood continues.
      e.blockUntil = now + cfg.blockMs + (e.blockUntil - now);
    } else {
      e.blockUntil = now + cfg.blockMs;
    }
    e.start = now;
    e.count = 0;
    windows.set(ip, e);
    return { blocked: true, remainingMs: e.blockUntil - now };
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
  const challenge = String(env.SITE_WAF_CHALLENGE || 'auto');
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
      // budget locked whole pages — CSS included — out of the WAF's own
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
    challenge: {
      mode: challenge === '0' || challenge === '1' ? challenge : 'auto',
      threshold: toInt(env.SITE_WAF_CHALLENGE_THRESHOLD, 100),
      secret: env.SITE_WAF_SECRET || null,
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
  const m = new RegExp(
    `(?:^|;\\s*)${name.replace(escaper, '\\$&')}=([^;]+)`,
  ).exec(cookie);
  return m ? m[1] : null;
};

const countActiveBans = (now) => {
  let active = 0;
  for (const e of ccLedger.values()) if (e.blockUntil > now) active += 1;
  return active;
};

/** Header-inspection rule hit: name-scoped on one header, or `*` = all. */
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

const BODY_CONTENT_TYPES = ['text/', 'application/json', 'application/x-www-form-urlencoded'];
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/** Extensions the static pipeline serves as cacheable files. */
const ASSET_EXT =
  /\.(?:css|m?js|json|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mov|m4v|mp3|ogg|oga|wav|flac|txt|xml|pdf|zip|webmanifest)$/i;
/** Route prefixes that always cost worker CPU (AI, OSINT, control plane). */
const API_PREFIX = /^\/(?:api|chat\/api|osint\/api)\//;

/**
 * Gate-13 request class. Only GET/HEAD of a known asset extension is 'asset';
 * documents, clean routes, API paths and every mutating method stay 'dynamic'.
 * Deliberately fail-safe: anything unrecognised is charged to the strict
 * budget, so a new route can never be born unthrottled.
 */
export function ccClass(pathname, method = 'GET') {
  if (!/^(?:GET|HEAD)$/i.test(String(method))) return 'dynamic';
  const path = String(pathname || '/');
  if (API_PREFIX.test(path)) return 'dynamic';
  if (ASSET_EXT.test(path.split('?')[0])) return 'asset';
  return 'dynamic';
}

/**
 * Paths whose body is model prompt text handed straight to Workers AI. There is
 * no SQL, shell or filesystem sink behind such a payload, so gate 12's
 * SQLi/RCE signatures match the exact *topics* this site's chat exists to
 * discuss. Kept deliberately narrow — /osint/api is NOT included because its
 * query really does drive outbound fetches, so its args/SSRF rules still
 * protect something. Gates 1-11 and 13 (IP, method, shape/size, url, args,
 * cookie, referer, UA, headers, range, per-IP CC) all still apply to these
 * paths, and handleChat() caps message count/length itself.
 *
 * These routes are SCORED, never blocked (see scoreBody). Measured on the real
 * corpus, the highest-scoring legitimate security question (6: "union all
 * select user,password from accounts") outscores four genuine attacks (3:
 * "; id", "169.254.169.254", "WAITFOR DELAY", "gopher://"). A single threshold
 * cannot separate topic from intent when there is no sink, so the score is
 * recorded as telemetry and enforcement stays on the gates that do have sinks.
 */
export const AI_PROMPT_ROUTES = ['/chat/api/'];
export const isAiPromptRoute = (path) => AI_PROMPT_ROUTES.some((p) => path.startsWith(p));

/**
 * Score a body against every post rule. Runs ALL rules, never early-exits.
 *
 * Weight 3 means the regex already embeds the syntax that makes the text an
 * attack (a shell/SQL metacharacter, a scheme, a tag, or a keyword-plus-clause
 * pairing). Weight 1 is a bare word that is also ordinary topic vocabulary on a
 * security site — `system(`, `eval(`, `java.lang`.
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
 * Read the gate-7 clone under WAF_BODY_CAP, preserving readBounded()'s null
 * semantics. Worker runtime: clone.body is a WHATWG ReadableStream → readBounded.
 * Node/node-fetch test runtime: body is a Node stream (no getReader) → cap via
 * arrayBuffer so oversized bodies still return null instead of throwing open.
 */
async function readBodyForGate(request) {
  const clone = request.clone();
  if (!clone.body || typeof clone.body.getReader === 'function') {
    return readBounded(clone, WAF_BODY_CAP);
  }
  const raw = await clone.arrayBuffer().catch(() => null);
  return raw && raw.byteLength <= WAF_BODY_CAP ? raw : null;
}

async function inspectRequest(request, conf) {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = ipKey(request);
  const now = Date.now();

  const block = (rule, status = conf.blockStatus) => ({ action: 'block', status, rule });
  const fail = (rule, status) => (conf.monitor ? { action: 'pass', monitorRule: rule } : block(rule, status));

  // Gate 1 — IP black/white
  if (IP_WHITE.size > 0 && IP_WHITE.check(ip)) return { action: 'pass', bypassed: 'ip-white' };
  if (IP_BLACK.size > 0 && IP_BLACK.check(ip)) return fail(`ip:${ip}`);

  // Gate 2 — HTTP method allowlist (block TRACE/CONNECT/etc. with 405)
  const method = request.method.toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    const mMethod = matchAny(method, MATCHERS.method);
    return fail(mMethod ? `method:${mMethod.note}` : `method:deny-${method}`, 405);
  }

  // Gate 3 — Under-Attack challenge (Nginx-Lua-Anti-DDoS). Explicit mode '1'
  // always gates; 'auto' gates once active bans exceed the threshold. A valid
  // signed cookie passes through; everything else gets the puzzle page.
  // If no operator secret is configured the gate stays disarmed: an unsigned
  // or default-keyed challenge is worse than none, since it can be forged.
  const ch = conf.challenge;
  const underAttack =
    ch.armed &&
    (ch.mode === '1' || (ch.mode === 'auto' && countActiveBans(now) >= ch.threshold));
  if (underAttack) {
    const token = parseCookie(request.headers.get('cookie'), CHALLENGE_COOKIE);
    const ok = await verifyChallengeToken(ch.secret, ip, token, now);
    if (!ok) {
      if (conf.monitor) return { action: 'pass', monitorRule: 'challenge:required' };
      return { action: 'challenge' };
    }
  }

  const lim = conf.limits;

  // Gate 4 — request structure (cheap header/URI-shape ceilings)
  if (url.pathname.length + url.search.length > lim.maxUriLen) return fail('limit:uri', 414);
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

  // Whitelisted URL → bypass inspection gates 5–13 for that path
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

  // Gate 8 — referer (whitelisted referers bypass)
  const referer = request.headers.get('referer');
  if (MATCHERS['white-referer'].length > 0 && matchAny(referer, MATCHERS['white-referer'])) {
    /* allowed through the referer gate; continue below */
  } else {
    const mRef = matchAny(referer, MATCHERS.referer);
    if (mRef) return fail(`referer:${mRef.note}`);
  }

  // Gate 9 — user-agent
  const mUa = matchAny(request.headers.get('user-agent'), MATCHERS['user-agent']);
  if (mUa) return fail(`user-agent:${mUa.note}`);

  // Gate 10 — header-inspection (name-scoped + all-header scan)
  for (const rule of MATCHERS.header) {
    if (headerRuleHit(request, rule)) return fail(`header:${rule.note}`);
  }

  // Gate 11 — multi-range flood filter (Nginx-Lua-Anti-DDoS: 100-segment cap).
  // media.js resolves single ranges per RFC 7233; this blocks slowloris-style
  // thousand-segment Range blasts before routing.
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

  // Gate 12 — body (inspect only textual content-types; clone, never consume).
  // AI prompt routes are scored as telemetry and always pass: their content is
  // arbitrary natural language with no sink behind it, so a rule match measures
  // topic, not intent (see scoreBody). Every other route keeps hard first-match.
  if (BODY_METHODS.has(request.method)) {
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    if (BODY_CONTENT_TYPES.some((k) => ct.includes(k))) {
      const buf = await readBodyForGate(request);
      const text = buf ? tryDecode(new TextDecoder().decode(buf)) : '';
      if (isAiPromptRoute(path)) {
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

  // Gate 13 — CC per-IP rate limit → 429 (monitor mode still never blocks).
  // Two classes, two ledgers: cacheable assets (and the Range requests media
  // streaming legitimately produces) are charged to a separate, larger budget
  // and never extend a ban — otherwise a page loading its own assets kept its
  // ban alive for the length of the load. Dynamic routes (documents, API,
  // anything non-GET) keep the strict budget and the sliding ban, which is
  // where the DoS exposure actually is.
  const cls = ccClass(path, request.method);
  const budget =
    cls === 'asset'
      ? { ratePerMinute: conf.cc.assetRatePerMinute, blockMs: conf.cc.assetBlockMs, windowMs: conf.cc.windowMs }
      : { ratePerMinute: conf.cc.ratePerMinute, blockMs: conf.cc.blockMs, windowMs: conf.cc.windowMs };
  const d = ccCheck(ccLedger, cls + ':' + ip, budget, now, {
    extend: conf.extendBans && cls === 'dynamic',
  });
  if (d.blocked) {
    if (conf.monitor) return { action: 'pass', monitorRule: 'cc:rate:' + cls };
    return { action: 'block', status: 429, rule: 'cc:rate:' + cls, remainingMs: d.remainingMs };
  }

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
    } else if (r.action !== 'challenge') {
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

/** Strict block body: minimal dark HTML, no-store, rule header for debugging. */
export function wafBlockResponse(status, rule, extra = {}) {
  const label =
    status === 429
      ? 'Too Many Requests'
      : status === 405
        ? 'Method Not Allowed'
        : status === 414
          ? 'URI Too Long'
          : status === 431
            ? 'Request Header Fields Too Large'
            : status === 416
              ? 'Range Not Satisfiable'
              : status === 413
                ? 'Content Too Large'
                : status === 417
                  ? 'Expectation Failed'
                  : 'Forbidden';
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