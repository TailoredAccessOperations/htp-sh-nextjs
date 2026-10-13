/**
 * POST /chat/api/dispatch {task, stream?} — inline subagent-style dispatch.
 * Condition matching (keywords + file globs) → lowest priority number wins →
 * safe Workers AI stand-in with that worker's role prompt. Public, stateless.
 */
import MANIFEST from './dispatch-manifest.json';
import { readBounded } from './api-util.js';
import { streamTextAi, aiChunksToTextStream, throttleBy, ipKey, streamCharLimit } from './ai.js';
import { sseFromTextStream, SSE_HEADERS } from './chat.js';

const LEDGER = new Map();
const THROTTLE_MS = 15000;
const MAX_TASK = 4000;
const MAX_TOKENS = 4096;

function globToRe(g) {
  const s = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/\\s]*').replace(/\u0000/g, '[^\\s]*');
  return new RegExp('(^|[\\s/"\'`])' + s + '($|[\\s"\'`,.:;)])', 'i');
}

export function matchTask(task) {
  const t = String(task || '').toLowerCase();
  const hits = [];
  for (const c of MANIFEST.categories) {
    const kw = c.keywords.filter((k) => t.includes(k.toLowerCase()));
    const files = c.files.filter((f) => globToRe(f).test(task));
    if (kw.length || files.length) hits.push({ c, kw, files });
  }
  hits.sort((a, b) => a.c.priority - b.c.priority || (b.kw.length + b.files.length) - (a.kw.length + a.files.length));
  const pick = hits[0];
  const cat = pick ? pick.c : MANIFEST.fallback;
  return {
    category: cat.id, agent: cat.agent, priority: cat.priority, action: cat.action,
    matched: pick ? { keywords: pick.kw, files: pick.files } : { keywords: [], files: [] },
    candidates: hits.map((h) => ({ category: h.c.id, priority: h.c.priority })),
    system: cat.system,
  };
}

const enc = new TextEncoder();
const frame = (ev, d) => enc.encode(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
function json(status, data) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export async function handleDispatch(request, env) {
  if (request.method === 'GET') {
    return json(200, { ok: true, categories: MANIFEST.categories.map(({ id, agent, priority, action, keywords }) => ({ id, agent, priority, action, keywords })), fallback: MANIFEST.fallback.id });
  }
  if (request.method !== 'POST') return json(405, { error: 'GET or POST' });
  let body;
  try {
    const buf = await readBounded(request, 32 * 1024);
    if (buf == null) return json(413, { error: 'body too large' });
    body = JSON.parse(new TextDecoder().decode(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf));
  } catch { return json(400, { error: 'expected a JSON body' }); }
  const task = typeof body?.task === 'string' ? body.task.trim() : '';
  if (!task) return json(400, { error: 'task required' });
  if (task.length > MAX_TASK) return json(400, { error: 'task too long' });

  const route = matchTask(task);
  const { system, ...pub } = route;
  if (body.dryRun === true) return json(200, { ok: true, route: pub });
  if (throttleBy(LEDGER, ipKey(request), THROTTLE_MS)) return json(429, { error: 'dispatch rate limit — once per 15 s', route: pub });
  if (!env.AI) return json(200, { ok: false, route: pub, reason: 'No Workers AI binding.' });

  let source;
  try {
    source = await streamTextAi(env, [
      { role: 'system', content: system + ' Be concise. You are an inline stand-in on htp.sh: you cannot run commands or edit files; say what you would do.' },
      { role: 'user', content: task },
    ], { max_completion_tokens: MAX_TOKENS });
  } catch (err) {
    return json(502, { ok: false, route: pub, error: 'AI backend failed', reason: err?.message || String(err) });
  }
  const inner = sseFromTextStream(aiChunksToTextStream(source), {}, null, streamCharLimit(MAX_TOKENS)).getReader();
  let sentRoute = false;
  const out = new ReadableStream({
    async pull(ctrl) {
      if (!sentRoute) { sentRoute = true; ctrl.enqueue(frame('route', pub)); return; }
      const { value, done } = await inner.read();
      if (done) ctrl.close(); else ctrl.enqueue(value);
    },
    cancel(r) { return inner.cancel(r); },
  });
  return new Response(out, { status: 200, headers: { ...SSE_HEADERS, 'X-Dispatch-Category': pub.category, 'X-Dispatch-Agent': pub.agent } });
}
