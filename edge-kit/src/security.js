/**
 * security.js — response/request security headers, and the CSP nonce handoff.
 *
 * Implements the Cloudflare "Managed Transforms" security options INSIDE the
 * Worker, for deployments where the Worker is the origin and you want the
 * behaviour in code (testable, auditable, per-route) rather than configured in
 * the dashboard.
 *
 *   HTTP REQUEST headers (added to upstream / sub-requests)
 *     SITE_SECURITY_REQ_MTLS             mTLS client-auth headers (request.cf.tlsClientAuth)
 *     SITE_SECURITY_REQ_LOCATION         visitor location headers (city/country/continent/lon/lat)
 *     SITE_SECURITY_REQ_REMOVE_VISITOR_IP  strip visitor-IP headers on upstream requests
 *     SITE_SECURITY_REQ_TRUE_CLIENT_IP   add True-Client-IP
 *       (mutually exclusive with REMOVE_VISITOR_IP; REMOVE wins if both set)
 *     SITE_SECURITY_REQ_LEAKED_CHECK     add Exposed-Credential-Check
 *
 *   HTTP RESPONSE headers (applied to every response the Worker returns)
 *     SITE_SECURITY_RES_STRIP_XPOWEREDBY  remove X-Powered-By / X-AspNet-* / X-Generator
 *     SITE_SECURITY_RES_SECURITY_HEADERS  CSP, HSTS, nosniff, X-Frame-Options,
 *       X-XSS-Protection, Referrer-Policy, Permissions-Policy, COOP, CORP
 *
 * All toggles are OFF unless the value is '1', 'true', or boolean true.
 *
 * ── The nonce handoff (read this before touching the optimizer) ────────────
 * The optimizer injects inline <script> tags (speculation rules, DOM cleanup,
 * stream-boost) but the CSP below has no 'unsafe-inline' for scripts. To let
 * them run without weakening the policy:
 *   1. optimizeResponse() sets NONCE_HEADER on the response,
 *   2. applyResponseSecurity() CONSUMES that header, deletes it, and splices
 *      `'nonce-<v>'` into the script-src directive.
 * The nonce never reaches the client as a response header, and no per-request
 * state is kept — applyResponseSecurity is a pure header transform, so it
 * stays safe on streaming responses.
 */

/** Header the optimizer sets on rewritten HTML so the CSP can carry its nonce. */
export const NONCE_HEADER = 'x-csp-nonce';

/** Feature-toggle reader shared by both layers. */
const on = (env, k) => env[k] === '1' || env[k] === 'true' || env[k] === true;

/** Resolved toggle state for both request and response layers. */
export function securityOptions(env = {}) {
  const req = {
    mtls: on(env, 'SITE_SECURITY_REQ_MTLS'),
    location: on(env, 'SITE_SECURITY_REQ_LOCATION'),
    removeVisitorIp: on(env, 'SITE_SECURITY_REQ_REMOVE_VISITOR_IP'),
    trueClientIp: on(env, 'SITE_SECURITY_REQ_TRUE_CLIENT_IP'),
    leakedCheck: on(env, 'SITE_SECURITY_REQ_LEAKED_CHECK'),
  };
  if (req.removeVisitorIp) req.trueClientIp = false; // mutually exclusive upstream
  const res = {
    removePoweredBy: on(env, 'SITE_SECURITY_RES_STRIP_XPOWEREDBY'),
    securityHeaders: on(env, 'SITE_SECURITY_RES_SECURITY_HEADERS'),
  };
  return { req, res };
}

// ── Request layer ──────────────────────────────────────────────────────────

/**
 * Visitor-IP-bearing request headers a Worker can see on an inbound request.
 * `CF-Connecting-IP` is set by Cloudflare and is not client-spoofable; the
 * others are, which is why REMOVE_VISITOR_IP exists.
 */
const VISITOR_IP_HEADERS = [
  'CF-Connecting-IP',
  'True-Client-IP',
  'X-Forwarded-For',
  'X-Real-IP',
  'CF-IPCountry',
];

const cfOf = (request) => (request && request.cf) || {};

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

/** The header pairs enrichment would add, for callers that build their own Request. */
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
 * stripped). Returns the ORIGINAL request untouched when nothing is enabled —
 * no allocation on the common path.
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
 * DEFAULT Content-Security-Policy — deliberately generic and LOCKED DOWN.
 *
 * You almost certainly need to widen one or two directives for your own site.
 * Prefer the narrowest edit: add the exact origin, not a wildcard. Override
 * wholesale with SITE_SECURITY_CSP.
 *
 * Notes on the directives that are easy to get wrong:
 *   · script-src has NO 'unsafe-inline'. That is the point of the nonce
 *     handoff above — do not "fix" a broken inline script by adding it.
 *   · object-src 'none' and base-uri 'self' close the two classic
 *     script-injection escalations (plugin objects, base-tag hijack).
 *   · frame-ancestors 'none' supersedes X-Frame-Options for CSP-aware UAs;
 *     X-Frame-Options is still sent below for legacy ones.
 *   · upgrade-insecure-requests upgrades http:// subresources and navigations.
 *   · img/style/connect are 'self'-only by default. Add third-party hosts
 *     explicitly (analytics, tile servers, font CDNs).
 */
export const DEFAULT_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self' blob:",
  "frame-src 'self'",
  'upgrade-insecure-requests',
].join('; ');

/** The response header set applied when SITE_SECURITY_RES_SECURITY_HEADERS is on. */
export const SECURITY_RESPONSE_HEADERS = (csp) => [
  ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload'],
  ['X-Content-Type-Options', 'nosniff'],
  ['X-Frame-Options', 'DENY'],
  ['X-XSS-Protection', '1; mode=block'],
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  [
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()',
  ],
  ['Cross-Origin-Opener-Policy', 'same-origin'],
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['Content-Security-Policy', csp],
];

/** Framework/server fingerprint headers that leak origin stack details. */
const FINGERPRINT_HEADERS = ['x-powered-by', 'x-aspnet-version', 'x-aspnetmvc-version', 'x-generator'];

/**
 * Splice `'nonce-<v>'` into the script-src directive of a CSP string.
 * Returns the CSP unchanged when there is no script-src directive.
 */
function withScriptNonce(csp, nonce) {
  if (!/script-src/.test(csp)) return csp;
  return csp.replace(/(script-src\s[^;]*?)(;|$)/i, (_, dir, term) => `${dir} 'nonce-${nonce}'${term}`);
}

/**
 * Wrap any Worker response (HTML, API JSON, media, errors) with the configured
 * response-layer security handling. Safe to call on streaming responses — the
 * body stream is passed through by reference, never buffered.
 *
 * If the response carries the optimizer's nonce header, it is consumed here,
 * deleted from the outgoing headers, and added to script-src.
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
    const csp =
      typeof env.SITE_SECURITY_CSP === 'string' && env.SITE_SECURITY_CSP
        ? env.SITE_SECURITY_CSP
        : DEFAULT_CSP;
    for (const [k, v] of SECURITY_RESPONSE_HEADERS(nonce ? withScriptNonce(csp, nonce) : csp)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
