/**
 * waf-challenge.js — Under-Attack challenge mode.
 *
 * Pattern: C0nw0nk / Nginx-Lua-Anti-DDoS "under attack" interstitial. When
 * armed, every request is gated behind a minimal interstitial; the server
 * mints a signed cookie and stamps it on the 503, the page waits ~1s and
 * reloads, and subsequent loads are verified server-side with WebCrypto.
 * A flood tool that ignores cookies stalls on the interstitial forever.
 *
 * Two deliberate improvements over the original Lua approach:
 *   1. The signing secret NEVER reaches the client. The page is a dumb timer;
 *      the cookie is `HttpOnly`, so the client cannot even read the token.
 *   2. There is NO hardcoded fallback secret. If `SITE_WAF_SECRET` is unset
 *      the challenge is not armed at all (see challengeSecretFor). The
 *      original shipped a default secret in the bundle, which meant anyone
 *      reading the source could mint valid cookies for any IP and walk
 *      straight through an armed gate. A per-isolate random secret is not an
 *      option either: mint and verify land on different isolates, so tokens
 *      would fail to verify and clients would reload forever. Failing to arm
 *      is the only safe fallback.
 */

export const CHALLENGE_COOKIE = '__uip';
export const CHALLENGE_TTL_SEC = 86400;

/** True when an operator supplied SITE_WAF_SECRET. */
export const challengeSecretSet = (env = {}) => !!env.SITE_WAF_SECRET;

/** One-shot warn guard, per isolate. */
let warned = false;

/**
 * The configured secret, or `null` when none is set (challenge not armed).
 * Warns once per isolate so a misconfigured deploy is visible in logs without
 * spamming every request.
 */
export function challengeSecretFor(env = {}) {
  if (env.SITE_WAF_SECRET) return env.SITE_WAF_SECRET;
  if (!warned) {
    warned = true;
    console.warn(
      '[waf] SITE_WAF_SECRET is not set — the Under-Attack challenge is DISARMED. ' +
        'Set it for any deployed environment: `wrangler secret put SITE_WAF_SECRET`. ' +
        'Without it the challenge cannot be signed safely, so gate 3 stays open ' +
        '(every other gate is unaffected).',
    );
  }
  return null;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function b64url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64URL[b0 >> 2];
    out += B64URL[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    if (b1 === undefined) break;
    out += B64URL[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 2)];
    if (b2 === undefined) break;
    out += B64URL[b2 & 63];
  }
  return out;
}

const keyCache = new Map();

function hmacKey(secret) {
  if (!keyCache.has(secret)) {
    keyCache.set(
      secret,
      crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, [
        'sign',
      ]),
    );
  }
  return keyCache.get(secret);
}

async function hmacSha1(secret, data) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return new Uint8Array(sig);
}

/**
 * Mint a signed challenge cookie value, valid for CHALLENGE_TTL_SEC.
 * Value: `base64url(HMAC-SHA1(secret, "ip:expiry")) + "." + expiry`.
 */
export async function signChallengeToken(secret, ip, now) {
  const exp = Math.floor(now / 1000) + CHALLENGE_TTL_SEC;
  const sig = await hmacSha1(secret, `${ip}:${exp}`);
  return `${b64url(sig)}.${exp}`;
}

/**
 * Server-side re-derivation check; rejects expired / tampered / forged tokens.
 * Fails closed on a null secret or a null token.
 */
export async function verifyChallengeToken(secret, ip, token, now) {
  if (!secret || !token || typeof token !== 'string') return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const sig = token.slice(0, dot);
  const exp = Number(token.slice(dot + 1));
  if (!Number.isFinite(exp) || exp < Math.floor(now / 1000)) return false;
  const expected = b64url(await hmacSha1(secret, `${ip}:${exp}`));
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/**
 * Minimal interstitial: stamped cookie + ~1s reload.
 *
 * Served WITHOUT the site's CSP (it needs a tiny inline script) and sets its
 * own deliberately narrow policy instead. `default-src 'none'` means the only
 * thing this page can execute is its own inline timer.
 */
export async function challengePage({ ip, secret, now }) {
  const token = await signChallengeToken(secret, ip, now);
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Checking your browser&hellip;</title>
<style>
  body{background:#0d1117;color:#c9d1d9;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0}
  main{max-width:34rem;padding:2.5rem;border:1px solid #30363d;border-radius:10px;text-align:center}
  h1{font-size:1.1rem;font-weight:600;letter-spacing:.02em;margin:0 0 .75rem}
  p{margin:0;font-size:.85rem;opacity:.65}
</style>
</head>
<body>
<main>
<h1>Checking your browser</h1>
<p>If you are not redirected in a few seconds, enable JavaScript and refresh.</p>
</main>
<script>setTimeout(function(){location.reload();},1000);</script>
</body>
</html>`;

  return new Response(body, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, private',
      'Retry-After': '30',
      'Set-Cookie': `${CHALLENGE_COOKIE}=${token}; Path=/; Max-Age=${CHALLENGE_TTL_SEC}; HttpOnly; SameSite=Lax`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
    },
  });
}
