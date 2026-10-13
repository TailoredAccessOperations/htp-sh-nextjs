/**
 * Security, worker-side.
 *
 * Ported from the @kitten BYTE worker (src/security.js) into still-firefly —
 * equivalents of Cloudflare's "Managed Transforms" security options,
 * implemented inside the Worker because the Worker IS the origin for this site.
 *
 *   HTTP REQUEST headers (added to upstream/sub-requests)
 *     - SITE_SECURITY_REQ_MTLS             → mTLS client-auth headers (from request.cf.tlsClientAuth)
 *     - SITE_SECURITY_REQ_LOCATION         → visitor location headers (city/country/continent/lon/lat)
 *     - SITE_SECURITY_REQ_REMOVE_VISITOR_IP → strip visitor-IP headers on upstream requests
 *     - SITE_SECURITY_REQ_TRUE_CLIENT_IP   → add True-Client-IP header
 *       (mutually exclusive with REMOVE_VISITOR_IP; REMOVE wins if both set)
 *     - SITE_SECURITY_REQ_LEAKED_CHECK     → add Exposed-Credential-Check header
 *
 *   HTTP RESPONSE headers (applied to every response the Worker returns)
 *     - SITE_SECURITY_RES_STRIP_XPOWEREDBY → remove X-Powered-By / X-AspNet-* / X-Generator
 *     - SITE_SECURITY_RES_SECURITY_HEADERS → security response headers (CSP, HSTS,
 *       nosniff, X-Frame-Options, X-XSS-Protection, Referrer-Policy, Permissions-Policy,
 *       Cross-Origin-Opener-Policy, Cross-Origin-Resource-Policy)
 *
 * All toggles are off unless the env var is '1' or 'true'. The CSP can be
 * overridden wholesale via SITE_SECURITY_CSP. If the optimizer tagged the
 * response with a CSP nonce (x-htp-csp-nonce), that nonce is spliced into
 * script-src so the injected speculation-rules / cleanup / stream-boost
 * scripts can run without weakening the policy with 'unsafe-inline'.
 */

// ── Feature toggles ────────────────────────────────────────────────────────

export function securityOptions(env = {}) {
  const on = (k) => env[k] === '1' || env[k] === 'true' || env[k] === true;
  const req = {
    mtls: on('SITE_SECURITY_REQ_MTLS'),
    location: on('SITE_SECURITY_REQ_LOCATION'),
    removeVisitorIp: on('SITE_SECURITY_REQ_REMOVE_VISITOR_IP'),
    trueClientIp: on('SITE_SECURITY_REQ_TRUE_CLIENT_IP'),
    leakedCheck: on('SITE_SECURITY_REQ_LEAKED_CHECK'),
  };
  if (req.removeVisitorIp) req.trueClientIp = false; // mutually exclusive upstream
  const res = {
    removePoweredBy: on('SITE_SECURITY_RES_STRIP_XPOWEREDBY'),
    securityHeaders: on('SITE_SECURITY_RES_SECURITY_HEADERS'),
  };
  return { req, res };
}

// ── Request layer ──────────────────────────────────────────────────────────

// Visitor-IP-bearing request headers a Worker can see on an inbound request.
const VISITOR_IP_HEADERS = [
  'CF-Connecting-IP',
  'True-Client-IP',
  'X-Forwarded-For',
  'X-Real-IP',
  'CF-IPCountry',
];

function cfOf(request) {
  return (request && request.cf) || {};
}

/** mTLS client-auth values (request.cf.tlsClientAuth) → request headers. */
function mtlsHeaderPairs(cf) {
  const t = cf.tlsClientAuth;
  if (!t || typeof t !== 'object') return [];
  const pairs = [];
  if (t.verified) pairs.push(['X-Cf-Mtls-Client-Verified', t.verified]);
  if (t.issuerDN) pairs.push(['X-Cf-Mtls-Client-Issuer-DN', t.issuerDN]);
  if (t.subjectDN) pairs.push(['X-Cf-Mtls-Client-Subject-DN', t.subjectDN]);
  if (t.serial) pairs.push(['X-Cf-Mtls-Client-Serial', t.serial]);
  if (t.certIssuerDN) pairs.push(['X-Cf-Mtls-Client-Cert-Issuer-DN', t.certIssuerDN]);
  if (Array.isArray(t.certVerify) && t.certVerify.length) {
    pairs.push(['X-Cf-Mtls-Client-Cert-Version', t.certVerify[0]]);
    if (t.certVerify[1]) pairs.push(['X-Cf-Mtls-Client-Cert-Serialize-Number', t.certVerify[1]]);
    if (t.certVerify[2]) pairs.push(['X-Cf-Mtls-Client-Cert-Signature', t.certVerify[2]]);
    if (t.certVerify[3]) pairs.push(['X-Cf-Mtls-Client-Cert-Not-Before', t.certVerify[3]]);
    if (t.certVerify[4]) pairs.push(['X-Cf-Mtls-Client-Cert-Not-After', t.certVerify[4]]);
  }
  return pairs;
}

/** Visitor geo (request.cf) → request headers. */
function locationHeaderPairs(cf) {
  const pairs = [];
  const put = (name, v) => {
    if (v !== undefined && v !== null && v !== '') pairs.push([name, String(v)]);
  };
  put('X-Visitor-City', cf.city);
  put('X-Visitor-Country', cf.country);
  put('X-Visitor-Continent', cf.continent);
  put('X-Visitor-Longitude', cf.longitude);
  put('X-Visitor-Latitude', cf.latitude);
  return pairs;
}

function visitorIpOf(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('True-Client-IP') ||
    request.headers.get('X-Forwarded-For') ||
    request.headers.get('X-Real-IP') ||
    ''
  );
}

/** Enrich an upstream request with the configured visitor-derived headers. */
export function enrichmentHeaders(request, env) {
  const { req } = securityOptions(env);
  const cf = cfOf(request);
  const out = [];
  if (req.mtls) out.push(...mtlsHeaderPairs(cf));
  if (req.location) out.push(...locationHeaderPairs(cf));
  if (req.trueClientIp) {
    const ip = visitorIpOf(request);
    if (ip) out.push(['True-Client-IP', ip]);
  }
  if (req.leakedCheck) out.push(['Exposed-Credential-Check', 'credential_missing']);
  return out;
}

/**
 * Return a request clone for upstream fetches carrying the configured security
 * request headers (and, when REMOVE_VISITOR_IP is on, with visitor-IP headers
 * stripped). If nothing is enabled, returns the original request unchanged.
 */
export function enrichRequest(request, env) {
  const { req } = securityOptions(env);
  const changing = req.removeVisitorIp || req.mtls || req.location || req.trueClientIp || req.leakedCheck;
  if (!changing) return request;

  const headers = new Headers(request.headers);
  if (req.removeVisitorIp) {
    for (const h of VISITOR_IP_HEADERS) headers.delete(h);
  }
  const clone = new Request(request, { headers });
  for (const [k, v] of enrichmentHeaders(request, env)) clone.headers.set(k, v);
  return clone;
}

// ── Response layer ─────────────────────────────────────────────────────────

/**
 * htp.sh Content-Security-Policy. Kept strict: no 'unsafe-inline' for scripts —
 * injected inline scripts (speculation rules / cleanup / stream-boost) run via
 * a per-response nonce spliced in by applyResponseSecurity. The single
 * `sha256-…` covers the Cloudflare Insights inline beacon the static pages use.
 */
export const DEFAULT_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://server.arcgisonline.com https://i.ytimg.com",
  "media-src 'self' blob: https://web.archive.org https://*.archive.org https://cdn.htp.sh",
  "font-src 'self' https://fonts.gstatic.com data: https://sv-animations.vercel.app https://sv-table.vercel.app https://sv-blocks.vercel.app https://sv-matrix.vercel.app https://sv-particles.vercel.app https://sv-agentation.vercel.app https://sv-efferd.pages.dev",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://sv-animations.vercel.app https://sv-table.vercel.app https://sv-blocks.vercel.app https://sv-efferd.pages.dev https://sv-matrix.vercel.app https://sv-particles.vercel.app https://sv-agentation.vercel.app",
  "script-src 'self' https://static.cloudflareinsights.com https://telegram.org 'sha256-G+gZhkk3VXy/eQdrKGmMfGUA+SG36q5Zu141r92znyc='",
  "connect-src 'self' blob: https://cloudflareinsights.com https://*.cloudflareinsights.com https://keybase.io https://cloudflare-dns.com https://dns.google https://basic.rethinkdns.com https://doh.dns.sb",
  "frame-src 'self' https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://money.team https://*.money.team https://t.me",
  "upgrade-insecure-requests",
].join('; ');

export const SECURITY_RESPONSE_HEADERS = (csp) => [
  ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload'],
  ['X-Content-Type-Options', 'nosniff'],
  ['X-Frame-Options', 'DENY'],
  ['X-XSS-Protection', '1; mode=block'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), accelerometer=("https://www.youtube.com" "https://www.youtube-nocookie.com"), gyroscope=("https://www.youtube.com" "https://www.youtube-nocookie.com"), autoplay=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), encrypted-media=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), fullscreen=(self "https://www.youtube.com" "https://www.youtube-nocookie.com"), picture-in-picture=(self "https://www.youtube.com" "https://www.youtube-nocookie.com")'],
  ['Cross-Origin-Opener-Policy', 'same-origin'],
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['X-Robots-Tag', 'index, follow, max-image-preview:large'],
  ['Content-Security-Policy', csp],
];

// Framework/server fingerprint headers that leak origin stack details.
const FINGERPRINT_HEADERS = ['x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator'];

/** Header the optimizer sets on rewritten HTML so the CSP can carry its nonce. */
export const NONCE_HEADER = 'x-htp-csp-nonce';

/**
 * Splice `'nonce-<v>'` into the script-src directive of a CSP string.
 * Returns the CSP unchanged when there is no script-src (unreachable here).
 */
function withScriptNonce(csp, nonce) {
  if (!/script-src/.test(csp)) return csp;
  return csp.replace(
    /(script-src\s[^;]*?)(;|$)/i,
    (_, dir, term) => `${dir} 'nonce-${nonce}'${term}`,
  );
}

/**
 * Wrap any Worker response (HTML, API JSON, media, errors) with the configured
 * response-layer security handling. Safe to call on streaming responses.
 *
 * If the response carries the optimizer's nonce header (x-htp-csp-nonce), it is
 * consumed here and the nonce is added to script-src so injected inline scripts
 * are allowed — without ever enabling 'unsafe-inline'.
 */
export function applyResponseSecurity(response, request, env) {
  const { res } = securityOptions(env);
  if (!res.removePoweredBy && !res.securityHeaders) return response;

  const headers = new Headers(response.headers);
  const nonce = headers.get(NONCE_HEADER);
  if (nonce) headers.delete(NONCE_HEADER);

  if (res.removePoweredBy) {
    for (const h of FINGERPRINT_HEADERS) headers.delete(h);
  }
  if (res.securityHeaders) {
    let csp =
      typeof env.SITE_SECURITY_CSP === 'string' && env.SITE_SECURITY_CSP
        ? env.SITE_SECURITY_CSP
        : DEFAULT_CSP;
    if (nonce) csp = withScriptNonce(csp, nonce);
    for (const [k, v] of SECURITY_RESPONSE_HEADERS(csp)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}