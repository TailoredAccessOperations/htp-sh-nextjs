/**
 * HTP /chat — ZeroBin-styled ephemeral AI chat worker route.
 * POST /chat/api/ask  {system?, messages:[{role,content}]}
 * Stateless: nothing persisted. Throttled 1 req / 30 s / IP (chat:ask bucket).
 */
import { applyResponseSecurity } from './security.js';
import { handleDispatch } from './dispatch.js';
import { readBounded } from './api-util.js';
import {
  runTextAi,
  streamTextAi,
  aiChunksToTextStream,
  throttleBy,
  ipKey,
  DEFAULT_MODEL,
  MAX_COMPLETION_TOKENS_CEILING,
  streamCharLimit,
} from './ai.js';

const CHAT_LEDGER = new Map();
const CHAT_THROTTLE_MS = 30000;
const MAX_MESSAGES = 20;
const MAX_MSG_CHARS = 16384;
const MAX_SYSTEM_CHARS = 2048;
/**
 * Generous ceiling for chat replies. The previous 1200 truncated generated code
 * mid-file, returning syntactically invalid output with no indication it was
 * cut. Held at the ai.js ceiling so the two cannot drift.
 */
const MAX_COMPLETION_TOKENS = MAX_COMPLETION_TOKENS_CEILING;
/** 20 messages at the per-message cap, plus the system string and JSON framing. */
const CHAT_BODY_CAP = 384 * 1024;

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

/** One SSE frame. `event` is a bare word; payload is JSON. */
function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  // Defeat proxy buffering, which otherwise holds the whole response and makes
  // streaming look identical to the JSON path.
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Wrap AI text deltas in an SSE stream.
 *
 * `maxChars` is a hard output bound. Workers AI ignores token limits when
 * `stream: true`, so without it a degenerate generation runs unbounded — one
 * measured loop reached 1.18M tokens before being killed. Hitting the bound
 * cancels the upstream read, which is what actually stops the spend; emitting
 * a `truncated` frame keeps the cut visible instead of passing it off as a
 * complete answer.
 *
 * `onFinish` reports chars/elapsed so the caller can log a real duration, since
 * Server-Timing can only carry time-to-first-byte for a response we return
 * before the body exists.
 */
export function sseFromTextStream(textStream, meta = {}, onFinish, maxChars = Infinity) {
  const reader = textStream.getReader();
  const encoder = new TextEncoder();
  const t0 = Date.now();
  let chars = 0;
  let cancelled = false;
  let truncated = false;

  return new ReadableStream({
    async pull(controller) {
      if (cancelled) return;
      // Loop rather than returning empty: yielding nothing from pull() leaves
      // the consumer's pending read unresolved, so a run of empty deltas would
      // hang the response instead of closing it.
      for (;;) {
        if (cancelled) return;
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          cancelled = true;
          controller.enqueue(
            encoder.encode(
              sse('error', { ok: false, error: 'AI backend failed', reason: err?.message || String(err) }),
            ),
          );
          controller.close();
          if (onFinish) onFinish({ chars, ms: Date.now() - t0, ok: false });
          return;
        }
        if (chunk.done) {
          cancelled = true;
          controller.enqueue(encoder.encode(sse('done', { ok: true, chars, truncated, ms: Date.now() - t0 })));
          controller.close();
          if (onFinish) onFinish({ chars, ms: Date.now() - t0, ok: true, truncated });
          return;
        }
        const text = typeof chunk.value === 'string' ? chunk.value : '';
        if (!text) continue; // empty delta: keep pulling

        if (chars + text.length > maxChars) {
          // Keep the prefix that fits, then stop for good. The remainder is
          // discarded rather than buffered, so memory stays bounded too.
          const room = Math.max(0, maxChars - chars);
          if (room > 0) {
            chars += room;
            controller.enqueue(encoder.encode(sse('delta', { text: text.slice(0, room) })));
          }
          truncated = true;
          cancelled = true;
          // `cancel()` returns a Promise. Without `await`, a rejection is not
          // thrown here, so this catch is dead code for exactly the case it
          // guards (an already-torn-down reader) and the rejection escapes as
          // unhandled. In workerd that terminates the request — the graceful
          // degradation path would be the thing that throws.
          try {
            await reader.cancel('output limit reached');
          } catch {
            /* already torn down */
          }
          controller.enqueue(
            encoder.encode(
              sse('truncated', { ok: true, chars, maxChars, reason: 'output length limit reached' }),
            ),
          );
          controller.enqueue(encoder.encode(sse('done', { ok: true, chars, truncated: true, ms: Date.now() - t0 })));
          controller.close();
          if (onFinish) onFinish({ chars, ms: Date.now() - t0, ok: true, truncated: true });
          return;
        }

        chars += text.length;
        controller.enqueue(encoder.encode(sse('delta', { text })));
        return;
      }
    },
    async cancel(reason) {
      // Client navigated away or hit stop. Cancel the AI read so generation
      // halts rather than continuing to bill for tokens nobody will see.
      // Async + awaited: `reader.cancel()` rejects when the reader is already
      // torn down, which is precisely the case this catch exists for, and an
      // un-awaited rejection is unhandled rather than caught.
      cancelled = true;
      // Account for the abort FIRST. This is stream telemetry; it must not be
      // delayed behind an await, or a caller that cancels synchronously (and
      // the test that proves this contract) would see no accounting at all.
      if (onFinish) onFinish({ chars, ms: Date.now() - t0, ok: true, aborted: true });
      try {
        await reader.cancel(reason);
      } catch {
        /* already torn down */
      }
    },
  });
}

/** True when the client asked for a streamed reply. */
export function wantsStream(request, body) {
  if (body && body.stream === true) return true;
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/event-stream');
}

async function handleAsk(request, env) {
  if (request.method !== 'POST') return json(405, { error: 'POST only' });

  let body;
  try {
    const buf = await readBounded(request, CHAT_BODY_CAP);
    if (buf == null) return json(413, { error: 'body too large' });
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
    if (!bytes.byteLength) return json(400, { error: 'expected a JSON body' });
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return json(400, { error: 'expected a JSON body' });
  }
  if (!body || typeof body !== 'object') return json(400, { error: 'expected a JSON object' });

  const system = typeof body.system === 'string' ? body.system.slice(0, MAX_SYSTEM_CHARS) : undefined;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return json(400, { error: 'messages must be a non-empty array' });
  if (body.messages.length > MAX_MESSAGES) return json(400, { error: 'messages must be ≤ 20' });

  const messages = [];
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') return json(400, { error: 'each message must be an object' });
    const role = m.role;
    const content = typeof m.content === 'string' ? m.content : '';
    if ((role !== 'user' && role !== 'assistant') || !content) return json(400, { error: 'message needs role user|assistant and non-empty content' });
    if (content.length > MAX_MSG_CHARS) return json(400, { error: 'message content too long' });
    messages.push({ role, content });
  }

  const ip = ipKey(request);
  if (throttleBy(CHAT_LEDGER, ip, CHAT_THROTTLE_MS)) {
    return json(429, { error: 'chat rate limit — once per 30 s' });
  }

  if (!env.AI) {
    return json(200, { ok: false, ai: false, reason: 'No Workers AI binding configured on this deployment.' });
  }

  const full = [
    ...(system ? [{ role: 'system', content: system }] : []),
    ...messages,
  ];

  const model = (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();

  if (wantsStream(request, body)) {
    // Validation and throttle already ran, so every failure above returned
    // clean JSON before we committed to a stream. Errors from here on are
    // delivered as an `error` SSE frame instead, because by then the 200 and
    // its headers are already on the wire.
    let source;
    try {
      source = await streamTextAi(env, full, { max_completion_tokens: MAX_COMPLETION_TOKENS });
    } catch (err) {
      console.error('[chat] AI stream start failed:', err?.message || err);
      return json(502, { ok: false, ai: false, error: 'AI backend failed', reason: err?.message || String(err) });
    }
    const tStart = performance.now();
    const charLimit = streamCharLimit(MAX_COMPLETION_TOKENS);
    const stream = sseFromTextStream(
      aiChunksToTextStream(source),
      { engine: 'workers-ai:' + model },
      (info) => {
        if (info.ok) {
          console.log(
            `[chat] stream done ${info.chars} chars in ${info.ms}ms` +
              `${info.truncated ? ' (TRUNCATED at output limit)' : ''}` +
              `${info.aborted ? ' (client aborted)' : ''}`,
          );
        }
      },
      charLimit,
    );
    return new Response(stream, {
      status: 200,
      headers: {
        ...SSE_HEADERS,
        // Total duration is unknown at return time; expose TTFB and let the
        // `done` frame carry the full number.
        'Server-Timing': `chat;desc="stream";dur=${(performance.now() - tStart).toFixed(1)}`,
      },
    });
  }

  try {
    const reply = await runTextAi(env, full, { max_completion_tokens: MAX_COMPLETION_TOKENS });
    return json(200, { ok: true, ai: true, engine: 'workers-ai:' + model, reply });
  } catch (err) {
    console.error('[chat] AI run failed:', err?.message || err);
    return json(502, { ok: false, ai: false, error: 'AI backend failed', reason: err?.message || String(err) });
  }
}

export function handleChat(request, env, ctx) {
  const t0 = performance.now();
  const url = new URL(request.url);
  const route = url.pathname.slice('/chat/api/'.length).split('/')[0];
  let response = route === 'ask'
    ? handleAsk(request, env)
    : route === 'dispatch'
    ? handleDispatch(request, env)
    : json(404, { error: 'unknown chat endpoint' });
  return Promise.resolve(response).then((res) => {
    res.headers.set('Server-Timing', `chat;dur=${(performance.now() - t0).toFixed(1)}`);
    return applyResponseSecurity(res, request, env);
  });
}