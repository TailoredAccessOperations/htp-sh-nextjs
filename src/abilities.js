/**
 * Public ability catalog for the still-firefly Worker.
 *
 * GET /api/abilities lists the routes this Worker actually serves.
 * GET /api/abilities/:id returns one. GET /api/abilities/health reports
 * which bindings are present, without echoing their values.
 * POST /api/vitals accepts one Core Web Vital and logs it. Nothing is stored.
 */
import { error, json, methodNotAllowed, noContent, readBounded } from './api-util.js';

export const SKILLS_APPLIED = [
  'htp747ebk',
  'workers-best-practices',
  'wrangler',
  'performance',
  'api-design-principles',
  'security-review',
  'grok-skill-utility',
];

const AREAS = new Set(['edge', 'ai', 'security', 'media', 'money', 'observability']);

/** @type {Array<{id:string, area:string, methods:string[], path:string, summary:string, skills:string[], auth:boolean}>} */
export const ABILITIES = [
  {
    id: 'assets',
    area: 'edge',
    methods: ['GET', 'HEAD'],
    path: '/',
    summary: 'Serve static assets through the Worker with cache, ETag, and HTML rewrite.',
    skills: ['htp747ebk', 'performance', 'workers-best-practices'],
    auth: false,
  },
  {
    id: 'upload',
    area: 'edge',
    methods: ['POST'],
    path: '/upload',
    summary: 'Accept an upload on non-origin hosts.',
    skills: ['workers-best-practices'],
    auth: false,
  },
  {
    id: 'security-headers',
    area: 'security',
    methods: ['GET', 'HEAD'],
    path: '/',
    summary: 'Apply CSP, HSTS, nosniff, and fingerprint stripping on responses.',
    skills: ['security-review', 'workers-best-practices'],
    auth: false,
  },
  {
    id: 'waf',
    area: 'security',
    methods: ['GET'],
    path: '/api/waf/status',
    summary: 'Read WAF engine status. Requires a bearer token.',
    skills: ['security-review'],
    auth: true,
  },
  {
    id: 'osint',
    area: 'ai',
    methods: ['GET', 'POST'],
    path: '/osint/api/analyze',
    summary: 'Visual geolocation. POST /osint/api/analyze, GET reverse, search, and iplookup.',
    skills: ['workers-best-practices'],
    auth: false,
  },
  {
    id: 'chat',
    area: 'ai',
    methods: ['POST'],
    path: '/chat/api/ask',
    summary: 'Ephemeral AI chat. The conversation is not stored.',
    skills: ['workers-best-practices'],
    auth: false,
  },
  {
    id: 'ai-gateway',
    area: 'ai',
    methods: ['GET', 'POST'],
    path: '/ai',
    summary: 'AI route catalog. Proxies to MCP when MCP_API_GATEWAY_URL is set.',
    skills: ['api-design-principles', 'workers-best-practices'],
    auth: false,
  },
  {
    id: 'money',
    area: 'money',
    methods: ['GET', 'POST'],
    path: '/api/money/spend-control',
    summary: 'Operator-wallet spend control. Signatures only; private keys are refused.',
    skills: ['security-review'],
    auth: false,
  },
  {
    id: 'media-range',
    area: 'media',
    methods: ['GET', 'HEAD'],
    path: '/',
    summary: 'Single-range responses for video, audio, and images.',
    skills: ['performance'],
    auth: false,
  },
  {
    id: 'telegram-video',
    area: 'media',
    methods: ['GET', 'HEAD'],
    path: '/cdn/1/',
    summary: 'Same-origin video bytes. The bot token stays on the Worker.',
    skills: ['security-review', 'performance'],
    auth: false,
  },
  {
    id: 'spark-archive',
    area: 'media',
    methods: ['GET', 'HEAD'],
    path: '/videos/spark-2016.mp4',
    summary: 'Stream the archived 2016 spark film.',
    skills: ['performance'],
    auth: false,
  },
  {
    id: 'abilities',
    area: 'observability',
    methods: ['GET'],
    path: '/api/abilities',
    summary: 'This catalog.',
    skills: ['api-design-principles', 'grok-skill-utility'],
    auth: false,
  },
  {
    id: 'vitals',
    area: 'observability',
    methods: ['POST'],
    path: '/api/vitals',
    summary: 'Accept one Core Web Vital measurement and log it. Nothing is stored.',
    skills: ['performance', 'workers-best-practices'],
    auth: false,
  },
];

const VITAL_METRICS = new Set(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']);
const VITAL_RATINGS = new Set(['good', 'needs-improvement', 'poor']);
const VITALS_CAP = 2048;

export function healthDocument(env = {}) {
  return {
    ok: true,
    status: 'live',
    bindings: {
      assets: true,
      ai: !!env.AI,
      mcpGateway: typeof env.MCP_API_GATEWAY_URL === 'string' && env.MCP_API_GATEWAY_URL.length > 0,
    },
  };
}

export function listAbilities(area) {
  if (area == null || area === '') return ABILITIES;
  return ABILITIES.filter((item) => item.area === area);
}

export function abilityById(id) {
  return ABILITIES.find((item) => item.id === id) || null;
}

function catalog(area) {
  return {
    ok: true,
    count: listAbilities(area).length,
    skillsApplied: SKILLS_APPLIED,
    abilities: listAbilities(area),
  };
}

export function handleAbilities(request, env = {}) {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/api/abilities';

  if (path === '/api/abilities/health') return json(healthDocument(env));

  if (path === '/api/abilities') {
    const area = url.searchParams.get('area');
    if (area != null && area !== '') {
      if (area.length > 32 || !AREAS.has(area)) {
        return error(400, 'invalid_area', 'area must be edge, ai, security, media, money, or observability');
      }
    }
    return json(catalog(area));
  }

  if (!path.startsWith('/api/abilities/')) {
    return error(404, 'not_found', 'Unknown abilities route');
  }
  const id = path.slice('/api/abilities/'.length);
  if (!id || id.includes('/')) return error(404, 'not_found', 'Unknown ability');
  const ability = abilityById(id);
  if (!ability) return error(404, 'not_found', 'Unknown ability');
  return json({ ok: true, ability });
}

export async function handleVitals(request) {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const type = String(request.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('application/json')) {
    return error(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const buf = await readBounded(request, VITALS_CAP);
  if (buf == null) return error(413, 'body_too_large', 'Vitals body exceeds 2048 bytes');
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
  if (!bytes.byteLength) return error(400, 'invalid_body', 'JSON body required');

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return error(400, 'invalid_json', 'Body must be JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return error(400, 'invalid_body', 'Body must be a JSON object');
  }
  const { metric, value, path, rating } = payload;
  if (!VITAL_METRICS.has(metric)) {
    return error(400, 'invalid_metric', 'metric must be LCP, INP, CLS, FCP, or TTFB');
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return error(400, 'invalid_value', 'value must be a non-negative finite number');
  }
  if (metric === 'CLS' ? value > 10 : value > 600000) {
    return error(400, 'invalid_value', 'value is outside the accepted range');
  }
  if (
    typeof path !== 'string' ||
    path.length < 1 ||
    path.length > 128 ||
    !path.startsWith('/') ||
    path.includes('..') ||
    path.includes('://') ||
    path.includes('\\') ||
    /[\u0000-\u001f]/.test(path)
  ) {
    return error(400, 'invalid_path', 'path must be a same-origin path');
  }
  if (rating != null && !VITAL_RATINGS.has(rating)) {
    return error(400, 'invalid_rating', 'rating must be good, needs-improvement, or poor');
  }

  console.log(JSON.stringify({
    event: 'web-vital',
    metric,
    value,
    path,
    rating: rating || null,
  }));
  return noContent();
}
