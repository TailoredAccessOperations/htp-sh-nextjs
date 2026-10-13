/**
 * index.js — barrel export for edge-kit.
 *
 * Two independent layers that happen to share a request:
 *
 *   WAF        wafRequest() → block / challenge / pass, before you route.
 *   OPTIMIZER  optimizeResponse() → rewritten HTML + hint headers, after you
 *              fetch, plus applyResponseSecurity() to finish the headers.
 *
 * Plus the security-header layer they share (the CSP nonce handoff couples the
 * optimizer to it, which is why they travel together).
 *
 * Typical Worker `fetch` shape — see docs/INTEGRATION.md for the full version:
 *
 *   const r = await wafRequest(request, env);
 *   if (r.action === 'block')     return wafBlockResponse(r.status, r.rule, ...);
 *   if (r.action === 'challenge') return challengePage({ ip, secret, now });
 *   ...
 *   let res = await env.ASSETS.fetch(enrichRequest(request, env));
 *   res = await optimizeResponse(res, request, env);
 *   return applyResponseSecurity(res, request, env);
 */

// ── WAF engine ─────────────────────────────────────────────────────────────
export {
  wafRequest,
  wafConfig,
  wafBlockResponse,
  wafMonitorStats,
  getWafCounters,
  getRuleCounts,
  buildIpMatcher,
  matchAny,
  ccCheck,
  ccClass,
  scoreBody,
  isAiPromptRoute,
  WAF_ENGINE,
  WAF_BODY_CAP,
  WAF_RULE_HEADER,
  WAF_MONITOR_HEADER,
  ALLOWED_METHODS,
  LIMITS,
} from './waf.js';

export {
  challengePage,
  challengeSecretFor,
  challengeSecretSet,
  signChallengeToken,
  verifyChallengeToken,
  CHALLENGE_COOKIE,
  CHALLENGE_TTL_SEC,
} from './waf-challenge.js';

export { handleWafApi } from './waf-api.js';

// ── Optimizer ──────────────────────────────────────────────────────────────
export { optimizeHtml, optimizeResponse } from './optimizer.js';
export { rewriteHtml, tokenizeHtml, minifyCss, unquoteTag } from './html-pagespeed.js';
export { imageDimensions, stripImageMetadata, sniffImageType } from './image-probe.js';
export { streamBoostScript, streamBoostBlock } from './stream-boost.js';

// ── Security headers ───────────────────────────────────────────────────────
export {
  applyResponseSecurity,
  enrichRequest,
  enrichmentHeaders,
  securityOptions,
  DEFAULT_CSP,
  SECURITY_RESPONSE_HEADERS,
  NONCE_HEADER,
} from './security.js';

/**
 * Types.
 * @typedef {import('./types.js').Env} Env
 * @typedef {import('./types.js').EdgeFetcher} EdgeFetcher
 * @typedef {import('./types.js').EdgeHandler} EdgeHandler
 */

// ── Shared primitives ──────────────────────────────────────────────────────
export { ipKey, readBounded, trimLedger, DEFAULT_BODY_CAP, LEDGER_CAP } from './shared.js';

// ── API helpers (only needed if you use the control plane) ──────────────────
export { json, error, noContent, methodNotAllowed, requireAuth } from './api-util.js';
