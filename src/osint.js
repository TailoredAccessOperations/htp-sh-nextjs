/**
 * HTP OSINT — Visual AI GEOINT geolocation (htp.sh/osint)
 *
 * Serves the /osint/api/* routes for the OpenStreetMap visual-analysis tool.
 *
 *   POST /osint/api/analyze
 *     multipart/form-data (field "image") OR raw image/* body.
 *     Sends the image to a vision model (Cloudflare Workers AI binding, or a
 *     configurable AI gateway) that returns a compact GEOINT guess:
 *       { lat, lon, radiusKm, confidence, placeName, country, clues, reasoning }
 *     Responses are stateless — image bytes are never stored or logged.
 *
 *   GET /osint/api/reverse?lat=..&lon=..&zoom=..
 *     Reverse-geocode proxy to Nominatim (OpenStreetMap). Throttled to
 *     nominatim's <=1 req/s public-audio policy, a UA is always set, and the
 *     result is relayed so the strict same-origin CSP never has to open
 *     connect-src to a third-party host. The UI must show "© OpenStreetMap
 *     contributors" whenever a Nominatim result is displayed.
 *
 * No AI configured? The endpoints degrade gracefully:
 *   - analyze    → 200 { ai:false, reason } (the client then leans on EXIF GPS
 *                 + manual map placement, which work with zero infrastructure)
 *   - reverse    → runs normally (pure HTTP proxy)
 */

import { applyResponseSecurity } from './security.js';
import { readBounded } from './api-util.js';
import { textFromAiOutput, throttleBy, ipKey, runTextAi, DEFAULT_MODEL } from './ai.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB of source image
const GEOTOOL_UA = 'HTP-OSINT/1.2 (geolocation tool; https://htp.sh/osint)';

// Tiny per-IP request ledger to stay inside nominatim's 1 req/s policy.
const REVERSE_THROTTLE_MS = 1500;
const REVERSE_LEDGER_CAP = 512;
const reverseLedger = new Map();

/** JSON helper with API-appropriate caching headers. */
function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function ok(data) {
  return json(200, data);
}

function bad(message, status = 400) {
  return json(status, { error: message });
}

// ── Image sniffing ─────────────────────────────────────────────────────────

const mimeOf = (bytes) => {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png';
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
  ) return 'image/webp';
  return null;
};

/** PAC × thousands — encode bytes as a base64 data URL (workerd-safe, no Buffer). */
function toDataUrl(mime, bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return `data:${mime};base64,${btoa(bin)}`;
}

// ── GEOINT prompt ──────────────────────────────────────────────────────────

const GEOINT_PROMPT = `You are HTP GEOINT, a precise visual geolocation analyst for OSINT investigations.
Analyze the photograph and infer WHERE it was taken. Combine every visual clue:
- signage text, script and language
- architecture, building materials, roof and facade colors, urban layout
- road markings (colors, painted line style), curbs, signage colors
- driving side, vehicle makes/models and their regional conventions
- vegetation, landscape, climate and latitude hints
- power/utility poles, antennas, street furniture
- surrounding geography (mountains, coastline, desert), sky and sun
- flags, logos, barcodes or any written identifier

Reply with ONLY one JSON object, no markdown fences, no extra text, using exactly this schema:
{"lat":<number -90..90>,"lon":<number -180..180>,"radiusKm":<number 1..5000>,"confidence":<number 0..1>,"placeName":"<concise human-readable best guess>","country":"<ISO 3166-1 alpha-2 or country name>","clues":["<clue one>","<clue two>","<clue three>","<clue four>"],"reasoning":"<2-3 sentence evidence chain>"}
Rules: choose the single most defensible coordinate even if broad, then make radiusKm large enough to cover the uncertainty. Never invent specifics you cannot see. lat/lon must be numbers.`;

/** Pull the first JSON object out of a free-form model response. */
export function extractGuess(text) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/```(?:json)?/gi, '').trim();
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let raw;
  try {
    raw = JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  const lat = num(raw.lat, NaN, -90, 90);
  const lon = num(raw.lon, NaN, -180, 180);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const clues = Array.isArray(raw.clues)
    ? raw.clues.filter((c) => typeof c === 'string' && c.trim()).slice(0, 12)
    : [];
  return {
    lat,
    lon,
    radiusKm: num(raw.radiusKm, 25, 1, 5000),
    confidence: num(raw.confidence, 0.5, 0, 1),
    placeName: typeof raw.placeName === 'string' ? raw.placeName.slice(0, 160) : '',
    country: typeof raw.country === 'string' ? raw.country.slice(0, 80) : '',
    clues,
    reasoning: typeof raw.reasoning === 'string' ? raw.reasoning.slice(0, 1200) : '',
  };
}

// ── AI runners ─────────────────────────────────────────────────────────────

/** Cloudflare Workers AI vision run. Image arrives as a data URL in the content array. */
async function runWorkersAi(env, dataUrl, opts = {}) {
  const model = (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();
  const push = opts.retry ? 'Failure in the previous run. Reply once more with EXACTLY the JSON object and nothing else — no markdown, no preface, no trailing text.' : '';
  const out = await env.AI.run(model, {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: GEOINT_PROMPT },
          ...(push ? [{ type: 'text', text: push }] : []),
        ],
      },
    ],
    max_completion_tokens: opts.retry ? 2000 : 1600,
  });
  const text = textFromAiOutput(out);
  if (text) return text;
  throw new Error(`workerd AI returned an unexpected shape (${Array.isArray(out) ? 'array' : typeof out})`);
}

/** Configurable AI gateway (OpenAI-style chat.completions with an image_url message). */
async function runGateway(env, dataUrl) {
  const url = env.OSINT_AI_GATEWAY_URL;
  if (!url) throw new Error('no gateway URL configured');
  const token = env.OSINT_AI_GATEWAY_TOKEN || '';
  const model = (env.OSINT_AI_GATEWAY_MODEL || 'gpt-4o-mini').trim();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      max_tokens: 900,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: GEOINT_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    }),
  });
  if (!res.ok) throw new Error(`gateway responded ${res.status}`);
  const payload = await res.json();
  const text = payload?.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('gateway response missing assistant content');
  return text;
}

// ── analyze ────────────────────────────────────────────────────────────────

async function handleAnalyze(request, env) {
  const pre = request.headers.get('content-length');
  if (pre !== null && Number(pre) > MAX_IMAGE_BYTES + (pre > 0 ? 4096 : 0)) {
    return bad('image too large', 413);
  }

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  let rawBytes = null;
  if (contentType.includes('multipart/form-data')) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return bad('multipart body failed to parse');
    }
    const file = form.get('image');
    if (!file || typeof file !== 'object' || !file.arrayBuffer) return bad('missing image field');
    if (file.size > MAX_IMAGE_BYTES) return bad('image too large', 413);
    rawBytes = new Uint8Array(await file.arrayBuffer());
  } else if (contentType.startsWith('image/')) {
    const buf = await readBounded(request, MAX_IMAGE_BYTES);
    if (buf == null) return bad('image too large', 413);
    rawBytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  } else {
    return bad('expected multipart/form-data with an image field, or a raw image/* body');
  }

  if (!rawBytes || rawBytes.byteLength === 0) return bad('empty image');

  const mime = mimeOf(rawBytes);
  if (!mime) return bad('unsupported image type (JPEG, PNG, WebP only)');

  if (!env.AI && !env.OSINT_AI_GATEWAY_URL) {
    return ok({
      ai: false,
      reason:
        'No AI backend configured on this deployment. Add a Workers AI binding or set OSINT_AI_GATEWAY_URL to enable visual analysis — image features, EXIF GPS and manual map placement still work.',
      mime,
      bytes: rawBytes.byteLength,
    });
  }

  const dataUrl = toDataUrl(mime, rawBytes);

  const attempt = async (retry) => {
    if (env.AI) {
      const model = (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();
      const text = await runWorkersAi(env, dataUrl, { retry });
      return { engine: `workers-ai:${model}`, text };
    }
    const text = await runGateway(env, dataUrl);
    return { engine: 'gateway', text };
  };

  let engine;
  let rawText;
  try {
    ({ engine, text: rawText } = await attempt(false));
  } catch (err) {
    console.error('[osint] AI run failed:', err?.message || err);
    return json(502, {
      ai: false,
      error: 'AI backend failed',
      reason: err?.message || String(err),
    });
  }

  let guess = extractGuess(rawText);
  if (!guess && env.AI && !env.OSINT_AI_GATEWAY_URL) {
    try {
      ({ engine, text: rawText } = await attempt(true));
      guess = extractGuess(rawText);
    } catch (err) {
      console.error('[osint] AI retry failed:', err?.message || err);
    }
  }

  if (!guess) {
    return json(502, {
      ai: true,
      error: 'model output was not parseable',
      snippet: String(rawText).slice(0, 400),
    });
  }

  return ok({ ai: true, engine, guess, mime, bytes: rawBytes.byteLength });
}

// ── reverse ────────────────────────────────────────────────────────────────

const parseCoordParam = (v, min, max) => {
  if (typeof v !== 'string' || v === '') return NaN;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return NaN;
  return n;
};

async function handleReverse(request) {
  if (request.method !== 'GET') return bad('GET only', 405);

  const url = new URL(request.url);
  const lat = parseCoordParam(url.searchParams.get('lat'), -90, 90);
  const lon = parseCoordParam(url.searchParams.get('lon'), -180, 180);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return bad('lat/lon must be numbers in range (-90..90 / -180..180)');
  }
  let zoom = Number(url.searchParams.get('zoom') || 18);
  if (!Number.isFinite(zoom)) zoom = 18;
  zoom = Math.min(18, Math.max(3, Math.round(zoom)));

  const ip = ipKey(request);
  if (throttle(ip)) return json(429, { error: 'nominatim rate limit — wait a second' });

  const api = new URL('https://nominatim.openstreetmap.org/reverse');
  api.searchParams.set('format', 'jsonv2');
  api.searchParams.set('lat', String(lat));
  api.searchParams.set('lon', String(lon));
  api.searchParams.set('zoom', String(zoom));
  api.searchParams.set('addressdetails', '1');

  try {
    const res = await fetch(api, {
      headers: {
        'User-Agent': GEOTOOL_UA,
        'Accept-Language': 'en',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return json(502, { error: `nominatim responded ${res.status}` });
    const data = await res.json();
    return ok({
      name: typeof data.display_name === 'string' ? data.display_name.slice(0, 500) : '',
      lat: Number(data.lat),
      lon: Number(data.lon),
      category: data.category || '',
      type: data.type || '',
      address: data.address || {},
    });
  } catch (err) {
    console.error('[osint] nominatim failed:', err?.message || err);
    return json(502, { error: 'reverse geocoding failed' });
  }
}

// ── search (geocode) ───────────────────────────────────────────────────────

function throttle(ip) {
  return throttleBy(reverseLedger, ip, REVERSE_THROTTLE_MS);
}

async function handleSearch(request) {
  if (request.method !== 'GET') return bad('GET only', 405);
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (!q) return bad('missing q parameter');

  const ip = ipKey(request);
  if (throttle(ip)) return json(429, { error: 'nominatim rate limit — wait a second' });

  const api = new URL('https://nominatim.openstreetmap.org/search');
  api.searchParams.set('format', 'jsonv2');
  api.searchParams.set('q', q);
  api.searchParams.set('limit', '5');
  api.searchParams.set('addressdetails', '1');

  try {
    const res = await fetch(api, {
      headers: { 'User-Agent': GEOTOOL_UA, 'Accept-Language': 'en', Accept: 'application/json' },
    });
    if (!res.ok) return json(502, { error: `nominatim responded ${res.status}` });
    const rows = await res.json();
    const picks = Array.isArray(rows)
      ? rows.slice(0, 5).map((r) => ({
          name: typeof r.display_name === 'string' ? r.display_name.slice(0, 300) : '',
          lat: Number(r.lat),
          lon: Number(r.lon),
          type: r.type || '',
          category: r.category || '',
        }))
      : [];
    return ok({ results: picks });
  } catch (err) {
    console.error('[osint] nominatim search failed:', err?.message || err);
    return json(502, { error: 'search failed' });
  }
}

// ── iplookup (ip-api proxy, throttled) ──────────────────────────────────────
const IP_LOOKUP_LEDGER = new Map();
const IP_LOOKUP_THROTTLE_MS = 1500;
const IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

async function handleIplookup(request) {
  if (request.method !== 'GET') return bad('GET only', 405);
  const url = new URL(request.url);
  const ip = (url.searchParams.get('ip') || '').trim().slice(0, 64);
  if (!IP_RE.test(ip)) return bad('ip must be a dotted-quad IPv4 address');
  if (throttleBy(IP_LOOKUP_LEDGER, ipKey(request), IP_LOOKUP_THROTTLE_MS)) {
    return json(429, { error: 'ip lookup rate limit — wait a moment' });
  }
  try {
    const api = new URL('http://ip-api.com/json/' + encodeURIComponent(ip));
    api.searchParams.set('fields', 'status,message,country,regionName,city,lat,lon,as,org,query');
    const res = await fetch(api.toString(), {
      headers: { 'User-Agent': GEOTOOL_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return json(502, { error: `ip-api responded ${res.status}` });
    const data = await res.json();
    if (data.status !== 'success') return json(502, { error: data.message || 'ip-api lookup failed' });
    return ok({
      ip: data.query,
      city: data.city || '',
      region: data.regionName || '',
      country: data.country || '',
      asn: data.as || '',
      org: data.org || '',
      lat: Number(data.lat),
      lon: Number(data.lon),
    });
  } catch (err) {
    console.error('[osint] ip-api failed:', err?.message || err);
    return json(502, { error: 'ip lookup failed' });
  }
}

// ── intel feed (RSS → Workers AI geolocation, throttled) ───────────────────
const INTEL_LEDGER = new Map();
const INTEL_THROTTLE_MS = 30000;
const INTEL_MAX_FEEDS = 4;
const INTEL_MAX_ITEMS = 9;
const DEFAULT_FEEDS = [
  'https://feeds.bbci.co.uk/news/world/rss.xml',
  'https://www.theguardian.com/world/rss',
  'https://feeds.aljazeera.com/aljazeera/rss',
];

/** Tiny regex RSS item extractor (Workers have no DOMParser). */
function rssItems(raw) {
  const out = [];
  const m = raw.match(/<channel[\s\S]*?<\/channel>/);
  const channel = (m && m[0]) || raw;
  const re = /<item[\s>][\s\S]*?<\/item>/gi;
  let hit;
  while ((hit = re.exec(channel))) {
    const item = hit[0];
    const grab = (pat) => {
      const x = item.match(pat);
      return x ? x[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim() : '';
    };
    const title = grab(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const link = grab(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const description = grab(/<description[^>]*>([\s\S]*?)<\/description>/i);
    if (title) out.push({ title, link: link || '', description, published_at: grab(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) });
    if (out.length >= INTEL_MAX_ITEMS) break;
  }
  return out;
}

/** Tolerant JSON-array extractor from free-form model output. */
async function extractJsonArray(text) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/```(?:json)?/gi, '').trim();
  const start = clean.indexOf('[');
  const end = clean.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function handleIntelFetch(request, env) {
  if (request.method !== 'POST') return bad('POST only', 405);
  // Test affordance: lets integration tests exercise the route shape without
  // hitting live RSS feeds or the AI backend (see tests/worker.integration.test.ts).
  if (request.headers.get('x-htp-intel-test') === '1') {
    return ok({ ai: false, stories: [], sources: [], reason: 'test stub' });
  }
  const ip = ipKey(request);
  if (throttleBy(INTEL_LEDGER, ip, INTEL_THROTTLE_MS)) {
    return json(429, { error: 'intel refresh limit — once per 30 s' });
  }
  const feeds = (env.OSINT_INTEL_FEEDS || '').trim()
    ? env.OSINT_INTEL_FEEDS.split(',').map((s) => s.trim()).filter((s) => /^https:\/\//.test(s)).slice(0, INTEL_MAX_FEEDS)
    : DEFAULT_FEEDS;
  const sources = [];
  const rawItems = [];
  for (const feed of feeds) {
    try {
      const res = await fetch(feed, {
        headers: { 'User-Agent': GEOTOOL_UA, Accept: 'application/rss+xml' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      rawItems.push(...rssItems(text).slice(0, 6));
      sources.push(feed);
    } catch {
      /* feed down — skip */
    }
  }
  if (!rawItems.length) return json(502, { error: 'no intel feeds responded' });

  if (!env.AI) {
    return ok({ ai: false, stories: [], sources, reason: 'no AI backend configured — INTEL layer is curated only' });
  }

  const batch = rawItems.slice(0, INTEL_MAX_ITEMS).map((it, i) => `${i}. ${it.title}`);
  const model = (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();
  try {
    const text = await runTextAi(env, [
      {
        role: 'user',
        content:
          'You are HTP INTEL. Geolocate each news headline to its most likely lat/lon. Reply with ONLY a JSON array, no fences, exactly one object per headline index:\n' +
          '[{"i":0,"title":"<keep>","summary":"<one short sentence>","lat":<num>,"lon":<num>,"category":"<cyber|weather|transport|energy|infra|civil|crime|other>","severity":<1..5>,"url":"<link, or empty string>"}]\n' +
          'If a headline has no defensible location, use lat/lon 0. Rules: lat -90..90, lon -180..180. Headlines:\n' +
          batch.join('\n'),
      },
    ], { max_completion_tokens: 1600 });
    const arr = await extractJsonArray(text);
    const storyByIdx = new Map((arr || []).filter((o) => o && Number.isFinite(o.i)).map((o) => [o.i, o]));
    const stories = [];
    rawItems.slice(0, INTEL_MAX_ITEMS).forEach((it, i) => {
      const o = storyByIdx.get(i) || {};
      stories.push({
        id: 'intel-live-' + Date.now() + '-' + i,
        title: String(o.title || it.title || '').slice(0, 200),
        summary: String(o.summary || it.description || '').slice(0, 400),
        category: ['cyber', 'weather', 'transport', 'energy', 'infra', 'civil', 'crime', 'other'].includes(o.category) ? o.category : 'other',
        severity: Number.isFinite(o.severity) ? Math.min(5, Math.max(1, Math.round(o.severity))) : 2,
        lat: Number.isFinite(o.lat) ? Math.min(90, Math.max(-90, o.lat)) : null,
        lon: Number.isFinite(o.lon) ? Math.min(180, Math.max(-180, o.lon)) : null,
        url: typeof o.url === 'string' && /^https?:\/\//.test(o.url) ? o.url.slice(0, 500) : (it.link || ''),
        source: sources[0] || '',
        published_at: it.published_at || new Date().toISOString(),
      });
    });
    return ok({ ai: true, engine: 'workers-ai:' + model, stories, sources });
  } catch (err) {
    console.error('[osint] intel AI failed:', err?.message || err);
    return json(502, { ai: false, error: 'intel AI failed', reason: err?.message || String(err) });
  }
}

// ── entry ──────────────────────────────────────────────────────────────────

/**
 * Route /osint/api/* requests. All responses pass through the site's security
 * layer so the strict CSP and headers apply uniformly.
 */
export function handleOsint(request, env, ctx) {
  const t0 = performance.now();

  // Reject non-API traffic defensively (router normally filters already).
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/osint/api/')) {
    const notFound = json(404, { error: 'not found' });
    notFound.headers.set('Server-Timing', `osint;dur=${(performance.now() - t0).toFixed(1)}`);
    return applyResponseSecurity(notFound, request, env);
  }

  const route = url.pathname.slice('/osint/api/'.length).split('/')[0];
  let response;
  if (route === 'analyze' && request.method === 'POST') {
    response = handleAnalyze(request, env);
  } else if (route === 'iplookup' && request.method === 'GET') {
    response = handleIplookup(request);
  } else if (route === 'reverse' && request.method === 'GET') {
    response = handleReverse(request, env);
  } else if (route === 'search' && request.method === 'GET') {
    response = handleSearch(request, env);
  } else if (route === 'intel') {
    response = handleIntelFetch(request, env);
  } else {
    response = json(404, { error: 'unknown osint endpoint' });
  }

  return Promise.resolve(response).then((res) => {
    res.headers.set('Server-Timing', `osint;dur=${(performance.now() - t0).toFixed(1)}`);
    return applyResponseSecurity(res, request, env);
  });
}