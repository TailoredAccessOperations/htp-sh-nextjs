/**
 * htp WAF control plane — /api/waf/status (config + rule counts + counters)
 * and /api/waf/self-test (proves the engine blocks a crafted hostile request
 * in-process, without emitting any external traffic).
 */
import { json, error, requireAuth } from './api-util.js';
import {
  WAF_ENGINE,
  getRuleCounts,
  getWafCounters,
  wafMonitorStats,
  wafConfig as getWafConfig,
  wafRequest,
} from './waf.js';

const PROBE_UA = 'sqlmap/1.0';

export async function handleWafApi(request, env) {
  const url = new URL(request.url);

  // Control plane reads only — no anonymous state mutation via POST/DELETE/etc.
  if (request.method !== 'GET') {
    return error(405, 'method_not_allowed', 'This WAF control-plane route is read-only (GET)');
  }

  // SECURITY: everything below this line discloses the anti-DDoS configuration
  // itself — per-category rule counts, every size/rate threshold, ban duration,
  // and (via monitorHits) the literal note text of rules that real traffic
  // trips. A WAF's value is that an attacker cannot read its rules, so serving
  // this anonymously turns the engine into an oracle. Gate it.
  // requireAuth fails closed: no API_TOKEN => 503, never open.
  const denied = await requireAuth(request, env);
  if (denied) return denied;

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
        extendBans: conf.extendBans,
        limits: conf.limits,
        challenge: {
          mode: conf.challenge.mode,
          threshold: conf.challenge.threshold,
          // Whether the challenge signature uses an operator-supplied secret.
          // false => the challenge is DISARMED (there is no fallback key).
          armed: !!conf.challenge.armed,
          secretSet: !!env.SITE_WAF_SECRET,
        },
      },
      rules: getRuleCounts(),
      counters: getWafCounters(),
      // Monitor-only hits. Gate 12 on AI prompt routes lands here: every rule
      // runs and the score is tallied, but it never blocks, because a prompt
      // has no SQL/shell sink. Tune the weights from this, not by guessing.
      monitorHits: wafMonitorStats(),
    });
  }

  if (url.pathname === '/api/waf/self-test') {
    // Crafted in-process probe (sqlmap UA). Runs the real engine; offCount
    // keeps its result out of the live counters. A UA-only probe is used so
    // gate 6 (user-agent) decides the rule — a query arg would be caught at
    // gate 3 (args) first and the watchdog asserts the user-agent rule.
    const probe = new Request('https://htp.sh/api/waf/self-test', {
      headers: { 'user-agent': PROBE_UA },
    });
    const r = await wafRequest(probe, env, { offCount: true });
    if (r.action === 'block') return json({ ok: true, blocked: true, status: r.status, rule: r.rule });
    return json({ ok: true, blocked: false });
  }

  return error(404, 'not_found', 'Unknown waf api route');
}