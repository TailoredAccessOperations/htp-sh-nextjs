/**
 * waf-api.js — the WAF control plane.
 *
 * Two read-only endpoints:
 *   GET /api/waf/status     live config + compiled rule counts + counters +
 *                           monitor-only hit tally
 *   GET /api/waf/self-test  proves the engine blocks a crafted hostile request
 *                           IN-PROCESS, with no external traffic
 *
 * Both are mounted under whatever prefix you pass to handleWafApi; the paths
 * are configurable so the package does not assume it owns `/api`.
 *
 * Read-only by design: the handler rejects every non-GET verb with 405.
 * Anonymous exposure of the counters is intentional (they are the input to
 * threshold tuning), but if your threat model does not accept that, either
 * (a) serve the status route from a separate hostname, or
 * (b) put requireAuth() in front of it. See docs/SECURITY.md.
 */
import { json, error } from './api-util.js';
import {
  WAF_ENGINE,
  getRuleCounts,
  getWafCounters,
  wafMonitorStats,
  wafConfig as getWafConfig,
  wafRequest,
} from './waf.js';

/** User-agent used by the self-test probe; matches data/waf/user-agent.json. */
const PROBE_UA = 'sqlmap/1.0';

const DEFAULT_ROUTES = { status: '/api/waf/status', selfTest: '/api/waf/self-test' };

/**
 * Match the request against the control-plane routes.
 *
 * Returns `null` — NOT a 404 — when the path is not one of ours. That is the
 * whole point of this function being separately callable: the natural wiring is
 *
 *     const api = await handleWafApi(request, env);
 *     if (api) return api;
 *
 * and a 404 here would swallow every request the site serves. Equally, the
 * 405 must be scoped to *our* paths only, or every POST in the application
 * would come back 405.
 *
 * @param {Request} request
 * @param {import("./types.js").Env} env
 * @param {{routes?: {status?: string, selfTest?: string}, selfTestUrl?: string}} [opts]
 * @returns {Promise<Response|null>} null when the request is not for this handler
 */
export async function handleWafApi(request, env, opts = {}) {
  const url = new URL(request.url);
  const routes = { ...DEFAULT_ROUTES, ...(opts.routes || {}) };

  const isStatus = url.pathname === routes.status;
  const isSelfTest = url.pathname === routes.selfTest;
  if (!isStatus && !isSelfTest) return null;

  // Control plane reads only — no anonymous state mutation via POST/DELETE/etc.
  if (request.method !== 'GET') {
    return error(405, 'method_not_allowed', 'This WAF control-plane route is read-only (GET)');
  }

  if (isStatus) {
    const conf = getWafConfig(env);
    return json({
      ok: true,
      engine: WAF_ENGINE,
      enabled: conf.enabled,
      config: {
        blockStatus: conf.blockStatus,
        cc: conf.cc,
        monitor: conf.monitor,
        extendBans: conf.extendBans,
        limits: conf.limits,
        apiPrefixes: conf.apiPrefixes,
        promptRoutes: conf.promptRoutes,
        challenge: {
          mode: conf.challenge.mode,
          threshold: conf.challenge.threshold,
          // false => no operator secret, so gate 3 is DISARMED. An armed
          // challenge with no key is a gate that looks armed but is not.
          secretSet: !!env.SITE_WAF_SECRET,
          armed: conf.challenge.armed,
        },
      },
      rules: getRuleCounts(),
      counters: getWafCounters(),
      // Monitor-only hits. Gate 12 on prompt routes lands here: every rule runs
      // and the score is tallied, but it never blocks. Tune the weights from
      // this, not by guessing.
      monitorHits: wafMonitorStats(),
    });
  }

  if (isSelfTest) {
    // Crafted in-process probe (sqlmap UA). Runs the real engine; offCount
    // keeps its result out of the live counters. A UA-only probe is used so
    // the user-agent gate decides the rule — a query arg would be caught at the
    // args gate first and the self-test would assert the wrong rule.
    const probe = new Request(opts.selfTestUrl || 'https://waf-self-test.invalid/api/waf/self-test', {
      headers: { 'user-agent': PROBE_UA },
    });
    const r = await wafRequest(probe, env, { offCount: true });
    if (r.action === 'block') {
      return json({ ok: true, blocked: true, status: r.status, rule: r.rule });
    }
    return json({ ok: true, blocked: false, action: r.action, failedOpen: !!r.failedOpen });
  }

  // Unreachable: the path was matched above. Kept as a defensive return so a
  // future edit that adds a route cannot fall off the end and return undefined.
  return error(404, 'not_found', 'Unknown waf api route');
}
